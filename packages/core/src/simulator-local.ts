import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  SCHEMA_VERSION,
  RelativePathSchema,
  SimulatorLocalConfigSchema,
  SimulatorModIdSchema,
  type SimulatorLocalConfig,
} from "@rwmod/schema";
import { resolveSimulatorComponent } from "./simulator-component.js";
import { acquireLockFile } from "./project-lock.js";
import { loadProjectConfig } from "./config.js";
import { prepareSimulatorArchive } from "./simulator-archive.js";
export { resolveSimulatorSources, hashSimulatorSource } from "./simulator-inputs.js";

export interface LinkedSimulatorSource {
  readonly config: SimulatorLocalConfig;
  readonly dependencyId: string;
  readonly kind: "project" | "workdir" | "archive";
  readonly path: string;
  readonly readOnly: boolean;
}

export function defaultSimulatorLocalConfigPath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const localRoot = environment["LOCALAPPDATA"] ?? join(homedir(), ".local", "share");
  return join(localRoot, "rwmod-toolkit", "local.json");
}

function validateAbsolutePaths(config: SimulatorLocalConfig, configPath: string): SimulatorLocalConfig {
  const entries = [
    ...(config.simulatorHome === undefined ? [] : [["simulatorHome", config.simulatorHome] as const]),
    ...Object.entries(config.sources).map(([id, path]) => [`sources.${id}`, path] as const),
    ...Object.entries(config.projects).map(([id, path]) => [`projects.${id}`, path] as const),
    ...Object.entries(config.archives).flatMap(([id, archive]) => [
      [`archives.${id}.sourcePath`, archive.sourcePath] as const,
      [`archives.${id}.runtimePath`, archive.runtimePath] as const,
    ]),
  ];
  for (const [field, path] of entries) {
    if (!isAbsolute(path)) {
      throw new Error(`本机配置 ${configPath} 的 ${field} 必须是绝对路径`);
    }
  }
  for (const [id, archive] of Object.entries(config.archives)) {
    if (config.sources[id] !== archive.runtimePath) {
      throw new Error(`本机配置 ${configPath} 的归档运行路径与 sources.${id} 不一致`);
    }
  }
  for (const id of Object.keys(config.projects)) {
    if (config.sources[id] === undefined) {
      throw new Error(`本机配置 ${configPath} 的项目 ${id} 缺少来源路径`);
    }
    if (config.archives[id] !== undefined) {
      throw new Error(`本机配置 ${configPath} 的来源 ${id} 不能同时是项目和归档`);
    }
  }
  return config;
}

export async function loadSimulatorLocalConfig(
  configPath = defaultSimulatorLocalConfigPath(),
): Promise<SimulatorLocalConfig> {
  const absolutePath = resolve(configPath);
  let source: string;
  try {
    source = await readFile(absolutePath, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") {
      return SimulatorLocalConfigSchema.parse({ schemaVersion: SCHEMA_VERSION, sources: {} });
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/u, ""));
  } catch (error) {
    throw new Error(`本机仿真配置不是有效 JSON：${absolutePath}`, { cause: error });
  }
  return validateAbsolutePaths(SimulatorLocalConfigSchema.parse(parsed), absolutePath);
}

async function saveSimulatorLocalConfig(
  config: SimulatorLocalConfig,
  configPath: string,
  expected: SimulatorLocalConfig,
): Promise<void> {
  const absolutePath = resolve(configPath);
  const parsed = validateAbsolutePaths(SimulatorLocalConfigSchema.parse(config), absolutePath);
  const stable = {
    ...parsed,
    sources: Object.fromEntries(Object.entries(parsed.sources).sort(([left], [right]) => left.localeCompare(right, "en"))),
    projects: Object.fromEntries(Object.entries(parsed.projects).sort(([left], [right]) => left.localeCompare(right, "en"))),
    archives: Object.fromEntries(Object.entries(parsed.archives).sort(([left], [right]) => left.localeCompare(right, "en"))),
  };
  const directory = dirname(absolutePath);
  await mkdir(directory, { recursive: true });
  const temporaryPath = join(
    directory,
    `.${basename(absolutePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const lock = await acquireLockFile(absolutePath + ".lock", "sim-link", true);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(stable, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    if (JSON.stringify(await loadSimulatorLocalConfig(absolutePath)) !== JSON.stringify(expected)) {
      throw new Error("登记文件已变更，请重试");
    }
    await rename(temporaryPath, absolutePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  } finally {
    await lock.release();
  }
}

async function existingDirectory(input: string): Promise<string> {
  const path = await realpath(resolve(input));
  if (!(await stat(path)).isDirectory()) {
    throw new Error(`路径不是目录：${input}`);
  }
  return path;
}

export async function linkSimulatorHome(
  directory: string,
  configPath = defaultSimulatorLocalConfigPath(),
): Promise<SimulatorLocalConfig> {
  const current = await loadSimulatorLocalConfig(configPath);
  const updated = SimulatorLocalConfigSchema.parse({
    ...current,
    simulatorSource: directory === "managed" ? "managed" : "external",
    simulatorHome: directory === "managed" ? undefined : await existingDirectory(directory),
  });
  await saveSimulatorLocalConfig(updated, configPath, current);
  return updated;
}

export async function linkSimulatorSource(
  source: string,
  dependencyId?: string,
  configPath = defaultSimulatorLocalConfigPath(),
): Promise<LinkedSimulatorSource> {
  const requestedId = dependencyId === undefined ? undefined : SimulatorModIdSchema.parse(dependencyId);
  const current = await loadSimulatorLocalConfig(configPath);
  const path = await realpath(resolve(source));
  const info = await stat(path);
  const archives = { ...current.archives };
  const projects = { ...current.projects };
  let sourceId: string;
  let kind: LinkedSimulatorSource["kind"];
  let runtimePath: string;
  if (info.isDirectory()) {
    let project: Awaited<ReturnType<typeof loadProjectConfig>> | undefined;
    try {
      project = await loadProjectConfig(path, { searchParents: false });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code !== "ENOENT") throw error;
    }
    if (project === undefined) {
      if (requestedId === undefined) throw new Error("工作目录模组必须显式提供 dependencyId");
      sourceId = requestedId;
      runtimePath = path;
      kind = "workdir";
      delete projects[sourceId];
    } else {
      sourceId = SimulatorModIdSchema.parse(project.config.projectId);
      if (requestedId !== undefined && requestedId !== sourceId) {
        throw new Error(`dependencyId 与源码项目 ID 不一致：${sourceId}`);
      }
      runtimePath = await existingDirectory(project.root);
      kind = "project";
      projects[sourceId] = project.configPath;
    }
    delete archives[sourceId];
  } else if (info.isFile()) {
    if (requestedId === undefined) throw new Error("模组归档必须显式提供 dependencyId");
    sourceId = requestedId;
    const archive = await prepareSimulatorArchive(path, configPath);
    runtimePath = archive.runtimePath;
    kind = "archive";
    archives[sourceId] = archive;
    delete projects[sourceId];
  } else {
    throw new Error(`模组来源必须是目录或归档文件：${source}`);
  }
  const updated = SimulatorLocalConfigSchema.parse({
    ...current,
    sources: { ...current.sources, [sourceId]: runtimePath },
    projects,
    archives,
  });
  await saveSimulatorLocalConfig(updated, configPath, current);
  return {
    config: updated,
    dependencyId: sourceId,
    kind,
    path: runtimePath,
    readOnly: kind !== "project",
  };
}

async function pathExists(path: string | undefined): Promise<boolean> {
  if (path === undefined) return false;
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return false;
    throw error;
  }
}

export async function simulatorInstallation(configPath: string, config: SimulatorLocalConfig) {
  const fallback = resolve(configPath) === resolve(defaultSimulatorLocalConfigPath()) || config.simulatorSource === "external"
    ? undefined : loadSimulatorLocalConfig;
  return resolveSimulatorComponent(config, configPath, fallback);
}

export async function getSimulatorLocalStatus(
  configPath = defaultSimulatorLocalConfigPath(),
): Promise<unknown> {
  const config = await loadSimulatorLocalConfig(configPath);
  const component = await simulatorInstallation(configPath, config).catch(error => ({
    ...error.details, verified: false, error: { code: error.code, message: error.message },
  }));
  const home = component.selectedHome ?? config.simulatorHome;
  return {
    configPath: resolve(configPath),
    component,
    simulatorHome: home,
    simulatorHomeExists: await pathExists(home),
    sources: await Promise.all(
      Object.entries(config.sources)
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(async ([id, path]) => ({
          id,
          path,
          exists: await pathExists(path),
          kind: config.archives[id] === undefined
            ? config.projects[id] === undefined ? "workdir" : "project"
            : "archive",
          readOnly: config.projects[id] === undefined,
          ...(config.projects[id] === undefined ? {} : { projectConfigPath: config.projects[id] }),
          ...(config.archives[id] === undefined ? {} : { archive: config.archives[id] }),
        })),
    ),
  };
}

/** 将项目或已登记依赖内的 TMX 映射为原版加载器标识。 */
export async function resolveSimulatorMap(
  input: string,
  projectId: string,
  sources: Readonly<Record<string, string>>,
): Promise<string> {
  const map = RelativePathSchema.parse(input).replaceAll("\\", "/").replace(/^assets\//u, "");
  if (!map.toLowerCase().endsWith(".tmx")) throw new Error(`仿真地图必须是 TMX：${input}`);
  const explicit = /^MOD\|([^/]+)\/(.+)$/u.exec(map);
  if (explicit !== null) {
    if (sources[explicit[1]!] === undefined) throw new Error(`地图所属模组未启用：${explicit[1]}`);
    return map;
  }
  const matches: string[] = [];
  for (const [id, source] of Object.entries(sources)) {
    if (!(await stat(source)).isDirectory()) continue;
    try {
      if ((await stat(join(source, map))).isFile()) matches.push(id);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  const selected = matches.length === 1 ? matches[0] : matches.includes(projectId) ? projectId : undefined;
  if (selected !== undefined) return `MOD|${selected}/${map}`;
  if (matches.length > 1) throw new Error(`地图 ${map} 命中多个模组：${matches.join("、")}；请使用 MOD|模组ID/路径`);
  if (map.startsWith("maps/")) return map;
  throw new Error(`找不到已启用模组中的地图：${map}；归档模组请显式使用 MOD|模组ID/路径`);
}
