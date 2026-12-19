import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import {
  canonicalJson, sha256, SimulatorModIdSchema, SimulatorSessionIdSchema, SimulatorScenarioRunDependencySchema,
  type ProjectConfig, type SimulatorLocalConfig, type SimulatorScenarioRunDependency,
} from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { collectPackFiles, includedByRules, isSimulatorRuntimeInput } from "./pack.js";
import { indexedProjectHash } from "./scan.js";
import { normalizeRelativePath, resolveWritableInsideRoot } from "./paths.js";


type Overlay = ReadonlyMap<string, Uint8Array | null>;
type Source = { root: string; config: ProjectConfig; overlay?: Overlay };
const inputRoot = ".rwmod/simulator/inputs";
const sourceName = (id: string) => sha256(id).slice(0, 16);

async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function directoryInput(root: string, rules: Pick<ProjectConfig["packing"], "include" | "exclude"> = { include: ["**/*"], exclude: [] as string[] },
  overlay?: Overlay, target?: string, previous?: string, config?: ProjectConfig) {
  const skippedArchives: string[] = [];
  const files = new Map((await collectPackFiles(root, rules.include, rules.exclude, undefined, undefined, skippedArchives))
    .map(file => [file.path, file.absolutePath]));
  for (const [path, bytes] of overlay ?? []) {
    if (normalizeRelativePath(path) !== path || path === ".") throw new Error("无效的候选输入路径：" + path);
    if (bytes === null) files.delete(path);
    else if (isSimulatorRuntimeInput(path, false) && includedByRules(path, rules.include, rules.exclude)
      && path.split("/").slice(0, -1).every(part => isSimulatorRuntimeInput(part, true))) files.set(path, join(root, path));
  }
  if (target) await mkdir(target, { recursive: true });
  const entries: { path: string; kind: string; contentHash: string }[] = [];
  const directories = new Map<string, Promise<unknown>>();
  skippedArchives.sort();
  const materialize = async (path: string) => {
    const bytes = overlay?.get(path) ?? await readFile(files.get(path)!);
    const contentHash = sha256(bytes);
    const entry = { path, kind: "file", contentHash };
    if (!target) return entry;
    const output = join(target, path);
    const dir = dirname(output);
    if (!directories.has(dir)) directories.set(dir, mkdir(dir, { recursive: true }));
    await directories.get(dir);
    // 只复用上一轮隔离副本，保持未变文件的纳秒时间戳，避免热同步误判地图变化。
    if (previous) {
      try {
        const prior = await resolveWritableInsideRoot(previous, path);
        if ((await lstat(prior)).isFile() && await fileHash(prior) === contentHash) {
          await link(prior, output);
          return entry;
        }
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    await writeFile(output, bytes, { flag: "wx" });
    return entry;
  };
  // 有界并行，保持哈希顺序。失败时等待同批写入全部结束，避免回收临时目录时仍有写入。
  const paths = [...files.keys()].sort();
  for (let i = 0; i < paths.length; i += 8) {
    for (const result of await Promise.allSettled(paths.slice(i, i + 8).map(materialize))) {
      if (result.status === "rejected") throw result.reason;
      entries.push(result.value);
    }
  }
  const extensions = new Set(config && [...config.configExtensions, ...config.customExtensions, ...config.assetExtensions].map(ext => ext.toLowerCase()));
  const projectHash = config && indexedProjectHash(config, entries.filter(entry => extensions.has(extname(entry.path).toLowerCase()))
    .map(entry => ({ path: entry.path, hash: entry.contentHash })).sort((a, b) => a.path.localeCompare(b.path, "en")));
  return { contentHash: sha256(canonicalJson(entries)), fileCount: entries.length, skippedArchives, projectHash };
}

export async function hashSimulatorSource(path: string): Promise<string> {
  return (await lstat(path)).isDirectory() ? (await directoryInput(path)).contentHash : fileHash(path);
}

function dependencyHash(dependencies: SimulatorScenarioRunDependency[]) {
  return sha256(canonicalJson(dependencies.map(({ id, contentHash }) => ({ id, contentHash }))));
}

export async function readSimulatorInputs(root: string, sessionId: string) {
  const directory = await resolveWritableInsideRoot(root, inputRoot + "/" + SimulatorSessionIdSchema.parse(sessionId));
  if (await lstat(directory + ".old").then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) throw Object.assign(new Error("上次输入切换未确认，请重启会话：" + sessionId), { code: "simulator_refresh_unconfirmed" });
  const manifest = await resolveWritableInsideRoot(root, inputRoot + "/" + sessionId + "/manifest.json");
  const saved = JSON.parse(await readFile(manifest, "utf8").catch(error => {
    if (error.code === "ENOENT") throw Object.assign(new Error("会话缺少独立的输入清单，请重新启动长驻会话：" + sessionId), { code: "simulator_input_missing" });
    throw error;
  }));
  const dependencies = SimulatorScenarioRunDependencySchema.array().parse(saved.dependencies);
  const sources = Object.fromEntries(dependencies.map(dep => [dep.id, join(directory, sourceName(dep.id) + (dep.sourceKind === "archive" ? ".rwmod" : ""))]));
  const snapshotProjectHash = typeof saved.snapshotProjectHash === "string" ? saved.snapshotProjectHash : undefined;
  return { directory, dependencies, sources, dependencyHash: dependencyHash(dependencies), refreshed: saved.refreshed === true, snapshotProjectHash };
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** 只回收工具登记且持有进程均已退出的快照，独立会话和批次不会互删。 */
export async function cleanSimulatorInputs(root: string) {
  const parent = await resolveWritableInsideRoot(root, inputRoot);
  await mkdir(parent, { recursive: true });
  for (const name of await readdir(parent)) {
    if (!/^[a-f0-9]{32}(?:\.next|\.old)?$/u.test(name)) continue;
    try {
      const marker = await resolveWritableInsideRoot(parent, name + "/owners.json");
      const owners: unknown = JSON.parse(await readFile(marker, "utf8"));
      if (Array.isArray(owners) && owners.every(pid => {
        if (!Number.isSafeInteger(pid) || pid <= 0) return false;
        return !running(pid);
      })) await rm(dirname(marker), { recursive: true, force: true });
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function resolveSimulatorSources(
  project: Source, local: SimulatorLocalConfig,
  modIds: readonly string[] = project.config.simulator.mods.filter(({ enabled }) => enabled).map(({ id }) => id),
  refresh?: { sessionId: string; pid: number },
) {
  const id = refresh ? SimulatorSessionIdSchema.parse(refresh.sessionId) : randomBytes(16).toString("hex");
  const parent = await resolveWritableInsideRoot(project.root, inputRoot);
  await mkdir(parent, { recursive: true });
  const directory = await resolveWritableInsideRoot(parent, id);
  const stage = refresh ? directory + ".next" : directory;
  const backup = directory + ".old";
  const dependencies: SimulatorScenarioRunDependency[] = [];
  let snapshotProjectHash: string | undefined;
  const roots = new Set<string>();
  const sources: Record<string, string> = Object.create(null);
  let updating = Promise.resolve();
  const owners = new Set([refresh?.pid ?? process.pid]);
  const saveOwners = async (dir: string) => {
    await writeFile(join(dir, "owners.tmp"), JSON.stringify([...owners]));
    await rename(join(dir, "owners.tmp"), join(dir, "owners.json"));
  };

  if (!refresh) await cleanSimulatorInputs(project.root);
  await mkdir(stage);
  try {
    await saveOwners(stage);
    for (const input of modIds) {
      const modId = SimulatorModIdSchema.parse(input);
      const self = modId === project.config.projectId;
      const source = self ? project.root : local.sources[modId];
      if (!source) throw new Error("缺少模组 ID 路径映射：" + modId);
      const root = await realpath(source);
      const archive = self ? undefined : local.archives[modId];
      const config = self ? project : local.projects[modId] ? await loadProjectConfig(local.projects[modId]!) : undefined;
      if (config && (config.config.projectId !== modId || await realpath(config.root) !== root)) throw new Error("登记项目与来源不一致：" + modId);
      if (roots.has(root) || dependencies.some(dep => dep.id.toLowerCase() === modId.toLowerCase())) {
        throw new Error("重复登记的仿真来源：" + modId);
      }
      roots.add(root);
      const name = sourceName(modId) + (archive ? ".rwmod" : "");
      const target = join(stage, name);
      sources[modId] = join(directory, name);
      if (archive) {
        if (refresh && await fileHash(root) !== archive.sha256) throw new Error("模组归档内容已变，请重新登记：" + modId);
        if (refresh && await fileHash(await resolveWritableInsideRoot(directory, name)).catch(() => "") === archive.sha256) {
          await link(join(directory, name), target);
        } else await copyFile(root, target);
        const contentHash = await fileHash(target);
        if (archive.sha256 !== contentHash) throw new Error("模组归档内容已变，请重新登记：" + modId);
        dependencies.push({ id: modId, sourcePath: archive.sourcePath, sourceKind: "archive", contentHash, fileCount: 1 });
      } else {
        const previous = refresh ? await resolveWritableInsideRoot(directory, name) : undefined;
        const { projectHash, ...info } = await directoryInput(root, config?.config.packing, self ? project.overlay : undefined,
          target, previous, self ? project.config : undefined);
        if (self) snapshotProjectHash = projectHash;
        dependencies.push({ id: modId, sourcePath: root, sourceKind: config ? "project" : "workdir", ...info });
      }
    }
    const prior = refresh ? await readSimulatorInputs(project.root, id) : undefined;
    const hash = dependencyHash(dependencies);
    const refreshed = prior && (prior.refreshed || prior.dependencyHash !== hash);
    await writeFile(join(stage, "manifest.json"), JSON.stringify({ dependencies, refreshed, snapshotProjectHash }));
    if (refresh) {
      await rename(directory, backup);
      try { await rename(stage, directory); }
      catch (error) { await rename(backup, directory); throw error; }
      // 仅在引擎明确确认之后由刷新调用方清理上一版。
    }
    return {
      id, sources, dependencies, snapshotProjectHash, dependencyHash: hash,
      async retain(pid: number, shared: boolean) {
        if (!shared) owners.clear();
        owners.add(pid);
        updating = updating.then(() => saveOwners(directory));
        await updating;
      },
      async dispose() {
        owners.delete(process.pid);
        if ([...owners].some(running)) await saveOwners(directory);
        else await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
