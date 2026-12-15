import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { ProjectConfigSchema, SCHEMA_VERSION, sha256, type ProjectConfig } from "@rwmod/schema";

export const PROJECT_CONFIG_FILENAME = "rwmod.config.json";

export function createDefaultProjectConfig(projectId: string): ProjectConfig {
  return ProjectConfigSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId,
    projectType: "mod",
    target: {
      primary: { version: "1.15", channel: "stable" },
      compatibility: [],
    },
    modRoot: ".",
    configExtensions: [".ini", ".template"],
    customExtensions: [],
    assetExtensions: [".png", ".jpg", ".jpeg", ".webp", ".ogg", ".wav", ".mp3"],
    permissions: { write: false },
    packing: {
      include: ["**/*"],
      exclude: [".rwmod/**", ".release/**", ".codegraph/**", ".git/**", "**/*.bak"],
      fixedTimestamp: "1980-01-01T00:00:00.000Z",
      outputName: `${projectId}.zip`,
    },
  });
}

export interface LoadedProjectConfig {
  readonly config: ProjectConfig;
  readonly configPath: string;
  readonly projectRoot: string;
  readonly root: string;
  readonly configured: boolean;
  readonly initialized?: boolean;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function defaultProjectId(root: string): string {
  const name = basename(root);
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(name)
    ? name : `mod-${sha256(name).slice(0, 16)}`;
}

export async function loadProjectConfig(
  pathOrDirectory: string,
  options: { readonly allowMissing?: boolean; readonly searchParents?: boolean } = {},
): Promise<LoadedProjectConfig> {
  const requested = resolve(pathOrDirectory);
  const explicit = requested.toLocaleLowerCase("en").endsWith(".json");
  const projectDirectory = explicit ? dirname(requested) : await realpath(requested);
  if (!explicit && !(await stat(projectDirectory)).isDirectory()) {
    throw new Error(`项目位置不是目录：${requested}`);
  }
  const searchParents = options.searchParents ?? true;
  let directory = projectDirectory;
  while (true) {
    const configPath = explicit ? requested : resolve(directory, PROJECT_CONFIG_FILENAME);
    try {
      const config = ProjectConfigSchema.parse(JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/u, "")));
      return { config, configPath, projectRoot: directory, root: resolve(directory, config.modRoot), configured: true };
    } catch (error) {
      if (!missing(error)) {
        if (error instanceof SyntaxError) throw new Error(`项目配置不是有效 JSON：${configPath}`, { cause: error });
        throw error;
      }
      if (explicit || !searchParents || dirname(directory) === directory) break;
      directory = dirname(directory);
    }
  }
  const configPath = explicit ? requested : resolve(projectDirectory, PROJECT_CONFIG_FILENAME);
  if (!options.allowMissing) {
    throw Object.assign(new Error(`项目配置不存在：${configPath}；请先运行 project init`), { code: "ENOENT" });
  }
  return {
    config: createDefaultProjectConfig(defaultProjectId(projectDirectory)),
    configPath, projectRoot: projectDirectory, root: projectDirectory, configured: false,
  };
}

export async function initializeProjectConfig(pathOrDirectory: string, projectId?: string): Promise<LoadedProjectConfig> {
  const requested = resolve(pathOrDirectory);
  const explicit = requested.toLocaleLowerCase("en").endsWith(".json");
  await mkdir(explicit ? dirname(requested) : requested, { recursive: true });
  const loaded = await loadProjectConfig(requested, { allowMissing: true, searchParents: false });
  if (loaded.configured) {
    if (projectId !== undefined && projectId !== loaded.config.projectId) {
      throw new Error(`当前项目 ID 为 ${loaded.config.projectId}，与请求的 ${projectId} 不一致`);
    }
    return { ...loaded, initialized: false };
  }
  const config = createDefaultProjectConfig(projectId ?? loaded.config.projectId);
  try {
    await writeFile(loaded.configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    return initializeProjectConfig(loaded.configPath, projectId);
  }
  return { ...loaded, config, configured: true, initialized: true };
}
