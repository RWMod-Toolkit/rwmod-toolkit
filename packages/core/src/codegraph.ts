import { execFile } from "node:child_process";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sha256, type JsonValue } from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { normalizeRelativePath } from "./paths.js";

const executeFile = promisify(execFile);
const batchExtensions = new WeakSet<RwmodCodeGraphCapability>();
const REQUIRED_PATCH_FILES = [
  "src/extraction/languages/rwmod.ts",
  "src/extraction/wasm/tree-sitter-rwmod.wasm",
  "src/resolution/rwmod-resolver.ts",
  "src/rwmod-project.ts",
  "src/types.ts",
] as const;

export interface RwmodCodeGraphCapability {
  readonly languageId: "rwmod";
  readonly baselineCommit: string;
  readonly patchManifestHash: string;
  readonly parserVersion: string;
  readonly grammarAbi: number;
  readonly codegraphVersion: string;
  readonly extensionVersion?: string;
  readonly extensionCommit?: string;
  readonly home: string;
  readonly entryPath: string;
  readonly provenance: "development" | "release";
}

export interface RwmodCodeGraphStatus {
  readonly available: boolean;
  readonly preferredForRead: boolean;
  readonly reason: "not_found" | "not_initialized" | "reindex_required" | "pending_changes" | "missing_rwmod_nodes" | "index_incomplete" | "index_incompatible" | "writer_locked" | "empty_index" | "ready";
  readonly indexPath?: string;
  readonly writer?: { pid: number; role: "index" | "sync" | "fallback" | "daemon" | "direct" };
  readonly guidance?: string;
  readonly projectRoot: string;
  readonly modRoot: string;
  readonly capability?: RwmodCodeGraphCapability;
  readonly initialized: boolean;
  readonly ready: boolean;
  /** 本次是否执行过 sync，当前可用性由 ready 与 pendingChanges 表示。 */
  readonly synced: boolean;
  readonly rebuildCommand?: readonly string[];
  readonly languages: readonly string[];
  readonly pendingChanges: Readonly<Record<string, number>>;
  readonly indexState?: string;
  readonly reindexRecommended?: boolean;
}

interface CodeGraphProjectPaths {
  readonly projectRoot: string;
  readonly modRoot: string;
}

interface CodeGraphStatusOptions {
  readonly sync?: boolean;
}

async function bytesIfFile(path: string): Promise<Uint8Array | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? readFile(path) : undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function objectJson(bytes: Uint8Array, path: string): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    throw new Error(`CodeGraph 能力文件不是有效 JSON：${path}`, { cause: error });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`CodeGraph 能力文件必须是 JSON 对象：${path}`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function safeEntrypoint(home: string, value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value) || value.split(/[\\/]/u).includes("..")) {
    return undefined;
  }
  return join(home, value);
}

function ancestors(path: string): readonly string[] {
  const values: string[] = [];
  let current = resolve(path);
  const root = parse(current).root;
  for (;;) {
    values.push(current);
    if (current === root) return values;
    current = dirname(current);
  }
}

async function capability(home: string): Promise<RwmodCodeGraphCapability> {
  const root = resolve(home);
  const layouts = [
    { provenance: "development" as const, baseline: join(root, "baseline.json"), manifest: join(root, "patch-manifest.json") },
    { provenance: "release" as const, baseline: join(root, "provenance", "baseline.json"), manifest: join(root, "provenance", "patch-manifest.json") },
  ];
  let selected: typeof layouts[number] | undefined;
  let baselineBytes: Uint8Array | undefined;
  let manifestBytes: Uint8Array | undefined;
  for (const layout of layouts) {
    const [baseline, manifest] = await Promise.all([bytesIfFile(layout.baseline), bytesIfFile(layout.manifest)]);
    if (baseline === undefined && manifest === undefined) continue;
    if (baseline === undefined || manifest === undefined) {
      throw new Error(`codegraph-rwmod 扩展的基线或补丁清单缺失：${root}`);
    }
    selected = layout;
    baselineBytes = baseline;
    manifestBytes = manifest;
    break;
  }
  if (selected === undefined || baselineBytes === undefined || manifestBytes === undefined) {
    throw new Error(`目录存在但不包含 codegraph-rwmod 能力证明：${root}`);
  }

  const baseline = objectJson(baselineBytes, selected.baseline);
  const manifest = objectJson(manifestBytes, selected.manifest);
  if (baseline["languageId"] !== "rwmod") {
    throw new Error(`CodeGraph 扩展未声明 rwmod 机器语言 ID：${root}`);
  }
  const baselineCommit = baseline["commit"];
  const grammarAbi = baseline["grammarAbi"];
  const files = manifest["files"];
  if (typeof baselineCommit !== "string" || !/^[a-f0-9]{40}$/u.test(baselineCommit)) {
    throw new Error(`CodeGraph 补丁基线提交无效：${root}`);
  }
  if (typeof grammarAbi !== "number" || !Number.isInteger(grammarAbi) || grammarAbi <= 0) {
    throw new Error(`CodeGraph RWMod 文法 ABI 无效：${root}`);
  }
  if (!Array.isArray(files) || files.some((path) => typeof path !== "string") ||
      REQUIRED_PATCH_FILES.some((required) => !files.includes(required))) {
    throw new Error(`CodeGraph 补丁清单缺少 RWMod 解析器或解析引用所需文件：${root}`);
  }

  const releasePath = join(root, "release.json");
  const releaseBytes = await bytesIfFile(releasePath);
  const release = releaseBytes === undefined ? undefined : objectJson(releaseBytes, releasePath);
  if (release !== undefined) {
    const capabilities = release["capabilities"];
    if (release["name"] !== "codegraph-rwmod" || !Array.isArray(capabilities) || !capabilities.includes("rwmod-language")) {
      throw new Error(`CodeGraph 发布清单未证明 rwmod-language 能力：${root}`);
    }
    if (release["baseline"] !== undefined && release["baseline"] !== baselineCommit) {
      throw new Error(`CodeGraph 发布清单与补丁基线提交不一致：${root}`);
    }
  }

  const releaseEntrypoint = safeEntrypoint(root, (release?.["entrypoints"] as Readonly<Record<string, unknown>> | undefined)?.["cli"]);
  const entryCandidates = [
    releaseEntrypoint,
    join(root, "upstream", "dist", "bin", "codegraph.js"),
    join(root, "runtime", "dist", "bin", "codegraph.js"),
  ].filter((path): path is string => path !== undefined);
  let entryPath: string | undefined;
  for (const candidate of entryCandidates) {
    if (await bytesIfFile(candidate) !== undefined) {
      entryPath = candidate;
      break;
    }
  }
  if (entryPath === undefined) throw new Error(`codegraph-rwmod 缺少可执行 CLI 入口：${root}`);

  const tag = baseline["tag"];
  const codegraphVersion = release?.["codegraphVersion"] ?? (typeof tag === "string" ? tag.replace(/^v/u, "") : undefined);
  if (typeof codegraphVersion !== "string" || codegraphVersion.length === 0) {
    throw new Error(`CodeGraph 版本信息无效：${root}`);
  }
  const result: RwmodCodeGraphCapability = {
    languageId: "rwmod",
    baselineCommit,
    patchManifestHash: sha256(manifestBytes),
    parserVersion: `tree-sitter-rwmod/abi-${grammarAbi}`,
    grammarAbi,
    codegraphVersion,
    ...(typeof release?.["version"] === "string" ? { extensionVersion: release["version"] } : {}),
    ...(typeof release?.["commit"] === "string" ? { extensionCommit: release["commit"] } : {}),
    home: root,
    entryPath,
    provenance: selected.provenance,
  };
  if (files.includes("src/rwmod-batch.ts")) batchExtensions.add(result);
  return result;
}

interface DiscoveryCandidate {
  readonly path: string;
  readonly explicit: boolean;
}

function discoveryCandidates(project?: string): readonly DiscoveryCandidate[] {
  const values: DiscoveryCandidate[] = [];
  const add = (path: string | undefined, explicit = false): void => {
    if (path === undefined || path.length === 0) return;
    const resolved = resolve(path);
    if (!values.some((candidate) => candidate.path === resolved)) values.push({ path: resolved, explicit });
  };
  add(process.env["RWMOD_CODEGRAPH_HOME"], true);
  if (project !== undefined) {
    for (const directory of ancestors(project)) {
      add(join(directory, "extensions", "codegraph-rwmod"));
      add(join(directory, "codegraph-rwmod"));
    }
  }
  for (const directory of ancestors(dirname(fileURLToPath(import.meta.url)))) {
    add(join(directory, "extensions", "codegraph-rwmod"));
  }
  return values;
}

async function hasCapabilityEvidence(home: string): Promise<boolean> {
  const [baseline, manifest, releaseBaseline, releaseManifest] = await Promise.all([
    bytesIfFile(join(home, "baseline.json")),
    bytesIfFile(join(home, "patch-manifest.json")),
    bytesIfFile(join(home, "provenance", "baseline.json")),
    bytesIfFile(join(home, "provenance", "patch-manifest.json")),
  ]);
  return baseline !== undefined || manifest !== undefined || releaseBaseline !== undefined || releaseManifest !== undefined;
}

export async function discoverRwmodCodeGraph(project?: string): Promise<RwmodCodeGraphCapability | undefined> {
  for (const candidate of discoveryCandidates(project)) {
    if (!await directoryExists(candidate.path)) continue;
    if (!await hasCapabilityEvidence(candidate.path)) {
      if (candidate.explicit) throw new Error(`目录存在但不包含 codegraph-rwmod 能力证明：${candidate.path}`);
      continue;
    }
    return capability(candidate.path);
  }
  return undefined;
}

// 同一进程只共享尚未完成的同步命令。响应字符串不可变，每个调用方独立解析。
const syncing = new Map<string, Promise<string>>();
const graphQueues = new Map<string, Promise<void>>();

async function executeCodeGraph(
  capability: RwmodCodeGraphCapability,
  args: readonly string[],
  stdin?: string,
): Promise<string> {
  if (args[0] !== "rwmod-batch" && args[0] !== "sync") return runCodeGraph(capability, args, stdin);
  const project = args.at(-1)!;
  const key = JSON.stringify([capability.entryPath, args, stdin]);
  const active = syncing.get(key);
  if (active) return active;
  const previous = graphQueues.get(project) ?? Promise.resolve();
  const job = previous.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await runCodeGraph(capability, args, stdin);
      } catch (error) {
        // 独立 CLI 进程可能争用上游文件锁，只重试尚未取得同步锁的请求。
        if (attempt >= 4 || !(error instanceof Error) ||
            !/LockUnavailableError: Sync could not acquire the file lock/u.test(error.message)) throw error;
        await delay(100 * 2 ** attempt + Math.random() * 100);
      }
    }
  });
  const tail = job.then(() => {}, () => {});
  syncing.set(key, job);
  graphQueues.set(project, tail);
  try { return await job; }
  finally {
    syncing.delete(key);
    if (graphQueues.get(project) === tail) graphQueues.delete(project);
  }
}

async function runCodeGraph(
  capability: RwmodCodeGraphCapability,
  arguments_: readonly string[],
  stdin?: string,
): Promise<string> {
  try {
    const processResult = executeFile(process.execPath, [capability.entryPath, ...arguments_], {
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (stdin !== undefined) {
      // 子进程在读取请求前退出时，由 executeFile 返回它的失败原因。
      processResult.child.stdin?.on("error", () => undefined).end(stdin);
    }
    return (await processResult).stdout;
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr.trim()
      : error instanceof Error ? error.message : String(error);
    throw new Error(`codegraph-rwmod 执行失败：${detail}`, { cause: error });
  }
}

async function executeCodeGraphJson(
  capability: RwmodCodeGraphCapability,
  arguments_: readonly string[],
  stdin?: string,
): Promise<JsonValue> {
  const stdout = await executeCodeGraph(capability, arguments_, stdin);
  try {
    return JSON.parse(stdout) as JsonValue;
  } catch (error) {
    throw new Error("codegraph-rwmod 没有返回有效 JSON", { cause: error });
  }
}

async function projectPaths(pathOrDirectory: string): Promise<CodeGraphProjectPaths> {
  const loaded = await loadProjectConfig(pathOrDirectory, { allowMissing: true });
  return { projectRoot: dirname(loaded.configPath), modRoot: loaded.root };
}

function pendingChanges(input: unknown): Readonly<Record<string, number>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input).flatMap(([key, value]) =>
    typeof value === "number" && Number.isFinite(value) ? [[key, value]] : [],
  ));
}

function hasPending(input: Readonly<Record<string, number>>): boolean {
  return Object.values(input).some((value) => value > 0);
}

function reportedIndex(status: Readonly<Record<string, JsonValue>>): Readonly<Record<string, JsonValue>> | undefined {
  const index = status["index"];
  return typeof index === "object" && index !== null && !Array.isArray(index)
    ? index as Readonly<Record<string, JsonValue>>
    : undefined;
}

function reportedProjectRoot(
  status: Readonly<Record<string, JsonValue>>,
  paths: CodeGraphProjectPaths,
): string {
  const reported = status["projectPath"];
  if (reported === undefined) return paths.projectRoot;
  if (typeof reported !== "string" || !isAbsolute(reported)) {
    throw new Error("codegraph-rwmod 返回的 projectPath 不是绝对路径");
  }
  const root = resolve(reported);
  const child = relative(root, paths.modRoot);
  if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`)) {
    throw new Error("codegraph-rwmod 返回的 projectPath 不包含当前 modRoot");
  }
  return root;
}

function modRelativeRoot(status: RwmodCodeGraphStatus): string {
  return relative(status.projectRoot, status.modRoot).replaceAll("\\", "/");
}

function filterQueryResult(
  result: JsonValue,
  status: RwmodCodeGraphStatus,
  limit: number,
): JsonValue {
  const prefix = modRelativeRoot(status);
  if (prefix === "") return result;
  if (!Array.isArray(result)) throw new Error("codegraph-rwmod 查询结果不是数组");
  const normalizedPrefix = prefix.toLocaleLowerCase("en");
  return result.filter((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const node = item["node"];
    if (typeof node !== "object" || node === null || Array.isArray(node)) return false;
    const filePath = node["filePath"];
    if (typeof filePath !== "string") return false;
    const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//u, "").toLocaleLowerCase("en");
    return normalized === normalizedPrefix || normalized.startsWith(`${normalizedPrefix}/`);
  }).slice(0, limit);
}

export async function getRwmodCodeGraphStatus(
  pathOrDirectory: string,
  options: CodeGraphStatusOptions = {},
): Promise<RwmodCodeGraphStatus> {
  const paths = await projectPaths(pathOrDirectory);
  const found = await discoverRwmodCodeGraph(paths.projectRoot);
  if (found === undefined) {
    return {
      available: false,
      preferredForRead: false,
      reason: "not_found",
      ...paths,
      initialized: false,
      ready: false,
      synced: false,
      languages: [],
      pendingChanges: {},
    };
  }

  return statusForExtension(paths, found, options);
}

// 锁文件只作诊断。过期清理由原生锁持有方负责，工具包不抢锁或停进程。
async function activeWriter(directory: string): Promise<RwmodCodeGraphStatus["writer"]> {
  for (const file of ["rebuild.pid", "codegraph.lock", "writer.pid"]) {
    try {
      const path = join(directory, file);
      const info = await lstat(path);
      if (!info.isFile() || info.size > 4096) continue;
      const lock = JSON.parse(await readFile(path, "utf8"));
      const pid = file === "codegraph.lock" ? lock : lock?.pid;
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      try { process.kill(pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") continue; }
      const role = file === "rebuild.pid" ? "index" : file === "codegraph.lock" ? "sync"
        : lock.mode === "daemon" || lock.mode === "fallback" ? lock.mode : "direct";
      return { pid, role };
    } catch { /* 写者已离开或尚未完成登记。 */ }
  }
  return undefined;
}

async function statusForExtension(paths: CodeGraphProjectPaths, found: RwmodCodeGraphCapability, options: CodeGraphStatusOptions) {
  let status = await executeCodeGraphJson(found, ["status", "--json", paths.projectRoot]) as Readonly<Record<string, JsonValue>>;
  const graphProjectRoot = reportedProjectRoot(status, paths);
  const indexPath = typeof status["indexPath"] === "string" ? status["indexPath"] : undefined;
  const writer = indexPath ? await activeWriter(indexPath) : undefined;
  const current = parseStatus(paths, found, status, false);
  if (writer?.role === "index" || writer?.role === "sync" || status["rebuildInProgress"] === true) {
    return { ...current, ready: false, preferredForRead: false, reason: "writer_locked" as const,
      ...(writer ? { writer } : {}), guidance: "专用索引正在写入，请等待完成再重试。不要移除锁文件。" };
  }
  if (!current.initialized && indexPath && resolve(indexPath) !== resolve(graphProjectRoot, ".codegraph") &&
      (await stat(join(graphProjectRoot, ".codegraph", "codegraph.db")).catch(() => undefined))?.isFile()) {
    return { ...current, reason: "index_incompatible" as const, guidance: "现有通用索引与专用索引隔离，请用补丁版 init 创建独立索引。" };
  }
  const index = reportedIndex(status);
  const synced = status["initialized"] === true && options.sync === true && index?.["reindexRecommended"] !== true;
  if (synced) {
    await executeCodeGraph(found, ["sync", graphProjectRoot]);
    status = await executeCodeGraphJson(found, ["status", "--json", graphProjectRoot]) as Readonly<Record<string, JsonValue>>;
  }
  const result = synced ? parseStatus(paths, found, status, true) : current;
  return writer ? { ...result, writer, guidance: "MCP 持有自动同步权。完整重建前请关闭对应会话或由其正常退出。" } : result;
}

function parseStatus(paths: CodeGraphProjectPaths, found: RwmodCodeGraphCapability,
  status: Readonly<Record<string, JsonValue>>, synced: boolean): RwmodCodeGraphStatus {
  const graphProjectRoot = reportedProjectRoot(status, paths);
  const index = reportedIndex(status);
  const pending = pendingChanges(status["pendingChanges"]);
  const languages = Array.isArray(status["languages"])
    ? status["languages"].filter((language): language is string => typeof language === "string")
    : [];
  const indexState = typeof index?.["state"] === "string" ? index["state"] : undefined;
  const reindexRecommended = index?.["reindexRecommended"];
  const initialized = status["initialized"] === true;
  const reason = !initialized
    ? "not_initialized"
    : reindexRecommended === true
      ? "reindex_required"
      : hasPending(pending)
        ? "pending_changes"
        : status["fileCount"] === 0 && indexState === "complete"
          ? "empty_index"
          : !languages.includes("rwmod")
          ? languages.length ? "index_incompatible" : "missing_rwmod_nodes"
          : indexState !== "complete" ? "index_incomplete" : "ready";
  const ready = reason === "ready";
  return {
    available: true,
    preferredForRead: ready,
    reason,
    ...paths,
    projectRoot: graphProjectRoot,
    capability: found,
    ...(typeof status["indexPath"] === "string" ? { indexPath: status["indexPath"] } : {}),
    ...(reason === "index_incompatible" ? { guidance: "索引未包含 RWMod 语言，请核对补丁入口和项目根目录后重建。" } : {}),
    ...(reason === "empty_index" ? { guidance: "索引为空，请核对模组目录、配置扩展名与排除范围。" } : {}),
    ...(!initialized || ["missing_rwmod_nodes", "index_incompatible", "reindex_required"].includes(reason)
      ? { rebuildCommand: [process.execPath, found.entryPath, initialized ? "index" : "init", graphProjectRoot] } : {}),
    initialized,
    ready,
    synced,
    languages,
    pendingChanges: pending,
    ...(indexState === undefined ? {} : { indexState }),
    ...(typeof reindexRecommended === "boolean" ? { reindexRecommended } : {}),
  };
}

function readyCodeGraph(status: RwmodCodeGraphStatus) {
  if (!status.available || status.capability === undefined) {
    throw new Error("未发现具备 rwmod 语言能力的 codegraph-rwmod 扩展");
  }
  if (!status.ready && status.guidance) throw Object.assign(new Error(status.guidance), { code: status.reason, details: status });
  if (!status.initialized) throw new Error(`CodeGraph 项目尚未初始化：${status.projectRoot}`);
  if (status.reindexRecommended === true) {
    throw new Error(`CodeGraph RWMod 索引需要完整重建，请用补丁版执行 index "${status.projectRoot}"`);
  }
  if (!status.languages.includes("rwmod")) throw new Error(`当前 CodeGraph 索引不包含 rwmod 语言节点，请使用补丁版 ${status.capability.extensionVersion ?? status.capability.parserVersion} 执行 node "${status.capability.entryPath}" index "${status.projectRoot}"`);
  if (!status.ready) throw new Error(`CodeGraph RWMod 索引不可用：${status.reason}`);
  return { capability: status.capability, status };
}

export type RwmodCodeGraphRequest =
  | { readonly op: "query"; readonly query: string; readonly kind?: string; readonly limit?: number }
  | { readonly op: "read"; readonly name?: string; readonly file?: string; readonly offset?: number; readonly limit?: number };

export type RwmodCodeGraphResult =
  | { readonly op: "query"; readonly result: JsonValue }
  | { readonly op: "read"; readonly text: string };

function prepareRequest(input: RwmodCodeGraphRequest) {
  if (input.op === "query") {
    const query = input.query.trim();
    if (!query || query.length > 512) throw new Error("CodeGraph 查询必须是 1..512 个字符");
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("CodeGraph 查询 limit 必须是 1..50");
    return { op: input.op, query, kind: input.kind, limit };
  }
  if (input.op !== "read" || (input.name === undefined && input.file === undefined)) throw new Error("CodeGraph 读取必须提供 name 或 file");
  const name = input.name?.trim();
  if (name !== undefined && (!name || name.length > 512)) throw new Error("CodeGraph 节点名称必须是 1..512 个字符");
  const offset = input.offset ?? 1;
  const limit = input.limit ?? 200;
  if (!Number.isInteger(offset) || offset < 1) throw new Error("CodeGraph 读取 offset 必须是正整数");
  if (!Number.isInteger(limit) || limit < 1 || limit > 2_000) throw new Error("CodeGraph 读取 limit 必须是 1..2000");
  // 与 node 命令保持一致。带路径分隔符的名称也要经过模组根目录检查。
  const file = input.file ?? (name && /[\\/]/u.test(name) ? name : undefined);
  return { op: input.op, name: input.file === undefined && file ? undefined : name,
    file: file === undefined ? undefined : normalizeRelativePath(file), offset, limit };
}

/** 未提供批量协议的已发布扩展沿用原命令，同一批只执行一次同步。 */
async function legacyRequest(ready: ReturnType<typeof readyCodeGraph>, input: ReturnType<typeof prepareRequest>): Promise<RwmodCodeGraphResult> {
  const prefix = modRelativeRoot(ready.status);
  if (input.op === "query") {
    const args = ["query", input.query, "--path", ready.status.projectRoot, "--limit", String(input.limit), "--json"];
    if (prefix) args.push("--path-prefix", prefix);
    if (input.kind !== undefined) args.push("--kind", input.kind);
    const result = await executeCodeGraphJson(ready.capability, args);
    return { op: "query", result: filterQueryResult(result, ready.status, input.limit) };
  }
  const args = ["node"];
  if (input.name !== undefined) args.push(input.name);
  args.push("--path", ready.status.projectRoot);
  if (input.file !== undefined) {
    const file = prefix ? prefix + "/" + input.file : input.file;
    args.push("--file", file, "--offset", String(input.offset), "--limit", String(input.limit));
  }
  return { op: "read", text: await executeCodeGraph(ready.capability, args) };
}

export async function batchRwmodCodeGraph(pathOrDirectory: string, requests: readonly RwmodCodeGraphRequest[]) {
  if (requests.length < 1 || requests.length > 32) throw new Error("CodeGraph 批量查询必须包含 1..32 项");
  const items = requests.map(prepareRequest);
  const paths = await projectPaths(pathOrDirectory);
  const found = await discoverRwmodCodeGraph(paths.projectRoot);
  if (!found) throw new Error("未发现具备 rwmod 语言能力的 codegraph-rwmod 扩展");
  if (!batchExtensions.has(found)) {
    const ready = readyCodeGraph(await statusForExtension(paths, found, { sync: true }));
    const results: RwmodCodeGraphResult[] = [];
    for (const item of items) results.push(await legacyRequest(ready, item));
    return { ...ready, results };
  }

  const payload = JSON.stringify({ modRoot: paths.modRoot, requests: items });
  const raw = await executeCodeGraphJson(found, ["rwmod-batch", "--path", paths.projectRoot], payload).catch(async error => {
    // 保持正常批量查询单进程，仅在索引错误时补充可操作的恢复信息。
    if (error instanceof Error && /LockUnavailableError|RebuildInProgressError|writer lock|索引|尚未初始化/u.test(error.message)) {
      readyCodeGraph(await statusForExtension(paths, found, {}));
    }
    throw error;
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw["results"]) ||
      raw["results"].length !== items.length || !raw["status"] || typeof raw["status"] !== "object" ||
      Array.isArray(raw["status"])) throw new Error("codegraph-rwmod 批量响应无效");
  const ready = readyCodeGraph(parseStatus(paths, found, raw["status"], true));
  const rows = raw["results"];
  const results = items.map((input, i): RwmodCodeGraphResult => {
    const row = rows[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("codegraph-rwmod 批量响应项无效");
    if (row["op"] === "query" && input.op === "query" && Array.isArray(row["result"])) {
      return { op: "query", result: filterQueryResult(row["result"], ready.status, input.limit) };
    }
    if (row["op"] === "read" && input.op === "read" && typeof row["text"] === "string") return { op: "read", text: row["text"] };
    throw new Error("codegraph-rwmod 批量响应与请求不匹配");
  });
  return { ...ready, results };
}

export async function queryRwmodCodeGraph(
  pathOrDirectory: string,
  query: string,
  options: { readonly limit?: number; readonly kind?: string } = {},
) {
  const { results, ...ready } = await batchRwmodCodeGraph(pathOrDirectory, [{ op: "query", query, ...options }]);
  const row = results[0];
  if (row?.op !== "query") throw new Error("CodeGraph 查询结果无效");
  return { ...ready, result: row.result };
}

export async function readRwmodCodeGraph(
  pathOrDirectory: string,
  input: { readonly name?: string; readonly file?: string; readonly offset?: number; readonly limit?: number },
) {
  const { results, ...ready } = await batchRwmodCodeGraph(pathOrDirectory, [{ op: "read", ...input }]);
  const row = results[0];
  if (row?.op !== "read") throw new Error("CodeGraph 读取结果无效");
  return { ...ready, text: row.text };
}
