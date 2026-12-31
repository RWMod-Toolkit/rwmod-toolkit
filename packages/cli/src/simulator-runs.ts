import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, rename, link, mkdir, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute, sep, dirname, join, relative, resolve } from "node:path";
import { CliUsageError } from "./args.js";
import { acquireLockFile, hashSimulatorSource, listSimulatorSessions, loadSimulatorScenarioFile, lockSimulatorRun, readSimulatorBatchReferences, SimulatorScenarioError, normalizeRelativePath, resolveWritableInsideRoot } from "@rwmod/core";
import { SIMULATOR_RUN_RECORD_VERSION, SimulatorRunProjectionSchema, type SimulatorRunProjection, type SimulatorScenarioRunRecord, sha256, SimulatorScenarioLoadFailureRecordSchema, SimulatorScenarioRunRecordSchema, SimulatorScenarioSchema } from "@rwmod/schema";

export const scenarioId = (projectId: string, path: string): string => sha256(`${projectId}\0${path.normalize("NFC")}`);

export async function writeJsonFile(path: string, value: unknown, compact = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, compact ? 0 : 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

const SIMULATOR_RUN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const SIMULATOR_RUN_MAX_BYTES = 2 * 1024 * 1024 * 1024;

async function runPathSize(path: string): Promise<number> {
  let info;
  try {
    info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("拒绝统计链接产物：" + path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return 0;
    throw error;
  }
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    total += await runPathSize(join(path, entry.name));
  }
  return total;
}

function safeRunArtifactPath(runsDirectory: string, input: string): string | undefined {
  const root = resolve(runsDirectory);
  const target = resolve(input);
  const child = relative(root, target);
  if (
    child.length === 0
    || child === ".."
    || child.startsWith(`..${sep}`)
    || child.startsWith("../")
    || isAbsolute(child)
  ) {
    return undefined;
  }
  return target;
}

interface SimulatorRunCleanupOptions {
  readonly protectedRuns?: ReadonlySet<string>;
  readonly dryRun?: boolean;
  readonly project?: string;
  readonly now?: number;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
  readonly batches?: { root: string; projectId: string; details: boolean; maxAgeDays: number | undefined };
}

type RunRecord = SimulatorScenarioRunRecord | ReturnType<typeof SimulatorScenarioLoadFailureRecordSchema.parse>;

export function projectIdentity(record: RunRecord, fullHash?: unknown) {
  const recordedProjectHash = record.project.hash;
  const result = record.phase === "load" ? null : record.result;
  const resultHash = result && typeof result === "object" && !Array.isArray(result) ? result["projectHash"] : null;
  const observed = [record.plan?.afterProjectHash, resultHash, fullHash].filter((h): h is string => typeof h === "string");
  const hashConflict = observed.some(hash => hash !== recordedProjectHash);
  // 旧版候选记录误写了基线。只有结果和计划一致时才据此归档，其他矛盾保留为未知。
  const confirmed = record.plan?.afterProjectHash === (resultHash ?? fullHash) && new Set(observed).size === 1;
  return { recordedProjectHash, hashConflict, projectHash: !hashConflict ? recordedProjectHash : confirmed ? observed[0]! : null };
}

function projectRun(record: RunRecord): SimulatorRunProjection {
  const loaded = record.phase === "load" ? null : record;
  const result = loaded?.result;
  const summary = result && typeof result === "object" && !Array.isArray(result) ? result : undefined;
  const assertions = summary?.["assertions"];
  const rejectionCount = summary?.["expectedRejectionCount"] ?? loaded?.evidence?.expectedRejectionCount;
  const details = record.error?.details;
  const error = details && typeof details === "object" && !Array.isArray(details) ? details : {};
  const code = typeof error["remoteCode"] === "string" ? error["remoteCode"] : record.error?.code;
  return {
    ...projectIdentity(record), projectId: record.project.id, plan: record.plan ?? null,
    ...(loaded?.scenario.content.group ? { group: loaded.scenario.content.group } : {}),
    ...(loaded?.scenario.content.supersedes ? { supersedes: loaded.scenario.content.supersedes } : {}),
    ...(code ? { failureCode: code } : {}),
    ...(typeof error["stepPath"] === "string" ? { stepPath: error["stepPath"] } : {}),
    expectedRejectionCount: typeof rejectionCount === "number" && Number.isSafeInteger(rejectionCount) && rejectionCount >= 0 ? rejectionCount : 0,
    scenarioId: scenarioId(record.project.id, record.scenario.path), scenario: record.scenario.path,
    scenarioHash: loaded?.scenario.hash ?? null, name: loaded?.scenario.name ?? null, previousRun: record.previousRun ?? null,
    phase: record.phase ?? (record.status === "success" ? null : loaded?.engine ? "run" : "startup"),
    assertionCount: Array.isArray(assertions) ? assertions.length : loaded?.evidence?.assertions.length ?? 0,
    engineBuildHash: loaded?.engine?.engineBuildHash ?? null, toolkitBuildHash: record.toolkit.buildHash,
    requestedNoNukes: loaded?.requestedNoNukes ?? null, requestedAiDifficulty: loaded?.requestedAiDifficulty ?? null,
    room: loaded?.engine ? { map: loaded.map, seed: loaded.seed, noNukes: loaded.noNukes ?? null, aiDifficulty: loaded.aiDifficulty ?? null } : null,
  };
}

export function parseRun(value: unknown) {
  return value && typeof value === "object" && "phase" in value && value.phase === "load"
    ? SimulatorScenarioLoadFailureRecordSchema.safeParse(value) : SimulatorScenarioRunRecordSchema.safeParse(value);
}

interface SimulatorRunIndex {
  status: "success" | "failed";
  pinned: boolean;
  finishedAt: string;
  bytes: number;
  hasRecording: boolean;
  deleting?: boolean;
  recordingStamps?: Record<string, string>;
  stamp?: string;
  projection?: SimulatorRunProjection;
  issue?: string;
}

function stampOf(info: Stats) {
  return [info.ino, info.size, info.mtimeMs, info.ctimeMs].join("/");
}

async function fileStamp(path: string) {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("运行记录或索引必须是普通文件");
  return stampOf(info);
}

export async function cachedIndex(root: string, name: string) {
  const path = join(root, name + ".index.json");
  if (!await fileStamp(path)) return undefined;
  const index = JSON.parse(await readFile(path, "utf8")) as SimulatorRunIndex;
  return validateIndex(index, name);
}

function validateIndex(index: SimulatorRunIndex, name: string) {
  if (typeof index?.pinned !== "boolean" || typeof index.hasRecording !== "boolean"
    || !Number.isSafeInteger(index.bytes) || index.bytes < 0 || !["success", "failed"].includes(index.status)
    || !Number.isFinite(Date.parse(index.finishedAt)) || (index.deleting !== undefined && typeof index.deleting !== "boolean")) {
    throw new Error("运行索引无效：" + name);
  }
  return index;
}

async function buildIndex(root: string, name: string, previous?: SimulatorRunIndex, record?: RunRecord) {
  const path = join(root, name + ".json");
  const stamp = await fileStamp(path);
  if (!stamp) return undefined;
  const value = record ?? JSON.parse(await readFile(path, "utf8"));
  if (typeof value?.pinned !== "boolean" || !["success", "failed"].includes(value.status) || !Number.isFinite(Date.parse(value.finishedAt))) return undefined;
  const unsupported = value.schemaVersion !== SIMULATOR_RUN_RECORD_VERSION;
  const parsed = record ?? (unsupported ? undefined : parseRun(value).data);
  const recording = join(root, name + "-recording");
  const hasRecording = typeof value.recordingDirectory === "string" && safeRunArtifactPath(root, value.recordingDirectory) === recording;
  const index: SimulatorRunIndex = {
    status: value.status, pinned: previous?.pinned ?? value.pinned, finishedAt: value.finishedAt, stamp, hasRecording,
    bytes: await runPathSize(path) + (hasRecording ? await runPathSize(recording) : 0),
    ...(parsed ? { projection: projectRun(parsed) } : {
      issue: unsupported ? "运行记录版本不匹配：" + String(value.schemaVersion).slice(0, 16) : "无法校验运行记录",
    }),
  };
  return index;
}

async function saveIndex(root: string, name: string, index: SimulatorRunIndex) {
  if (index.stamp !== await fileStamp(join(root, name + ".json"))) throw new Error("运行记录已变化：" + name);
  await writeJsonFile(join(root, name + ".index.json"), index);
}

export async function publishRun(root: string, name: string, record: RunRecord) {
  const lock = await lockSimulatorRun(root, name);
  try {
    await writeJsonFile(join(root, name + ".json"), record);
    await saveIndex(root, name, (await buildIndex(root, name, undefined, record))!);
  } finally { await lock.release(); }
}

export async function pinRun(root: string, name: string, pinned: boolean) {
  const lock = await lockSimulatorRun(root, name);
  try {
    const existing = await cachedIndex(root, name);
    if (existing?.deleting) throw new CliUsageError("记录正在删除");
    const index = await buildIndex(root, name, existing);
    if (!index) throw new CliUsageError("运行记录不存在：" + name);
    index.pinned = pinned;
    await saveIndex(root, name, index);
    return { path: name + ".json", ...index };
  } finally { await lock.release(); }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (; ;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await task(item);
    }
  }));
  return results;
}

async function listIndex(root: string, name: string) {
  const index = await cachedIndex(root, name);
  if (index?.deleting) return;
  if (index?.stamp && index.stamp === await fileStamp(join(root, name + ".json"))
    && (typeof index.issue === "string" || SimulatorRunProjectionSchema.safeParse(index.projection).success)) return index;
  const rebuilt = await buildIndex(root, name, index);
  if (!rebuilt) throw new Error("无法解析运行记录");
  return rebuilt;
}

// 汇总仅用于查询。置顶和清理仍在单条记录锁内独立核验，不能信任汇总作删除决策。
type RunCatalog = Record<string, { stamp: string; index: SimulatorRunIndex }>;
let lastCatalog: { directory: string; rows: RunCatalog } | undefined;

async function readCatalog(path: string): Promise<RunCatalog> {
  if (!await fileStamp(path)) return {};
  try {
    const { version, rows, digest } = JSON.parse(await readFile(path, "utf8")) ?? {};
    if (version === SIMULATOR_RUN_RECORD_VERSION && rows && typeof rows === "object" && sha256(JSON.stringify(rows)) === digest) return rows;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {};
}

async function runStamp(directory: string, name: string) {
  const [record, sidecar] = await Promise.all([".json", ".index.json"].map(suffix => fileStamp(join(directory, name + suffix))));
  if (!record) throw new Error("运行记录已移除");
  return record + "|" + (sidecar ?? "");
}

export async function latestScenarioRuns(root: string, projectId: string, hash?: string, history = false, readOnly = false,
  page?: { phase: string | undefined; offset: number; limit: number }) {
  const directory = await resolveWritableInsideRoot(root, ".rwmod/simulator/runs");
  const entries = await readdir(directory, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return [];
  });
  const issues: { path: string; reason: string }[] = [];
  const catalogPath = join(directory, "history-cache.json");
  const prior = readOnly && lastCatalog?.directory === directory ? lastCatalog.rows : await readCatalog(catalogPath);
  const current: RunCatalog = Object.create(null);
  let changed = false;
  const results = await mapWithConcurrency(entries, 12, async entry => {
    if (!entry.isFile() || !/^run-.+\.json$/u.test(entry.name) || entry.name.endsWith(".index.json")) return;
    try {
      const name = entry.name.slice(0, -5);
      const stamp = await runStamp(directory, name);
      const row = prior[name];
      let index: SimulatorRunIndex | undefined;
      if (row?.stamp === stamp && (typeof row.index?.issue === "string" || SimulatorRunProjectionSchema.safeParse(row.index?.projection).success)) {
        index = validateIndex(row.index, name);
      } else {
        index = await listIndex(directory, name);
        if (!index) return;
        if (stamp !== await runStamp(directory, name)) throw new Error("运行记录在读取期间已变化");
        changed = true;
      }
      current[name] = { stamp, index };
      if (index?.issue) throw new Error(index.issue);
      const p = index?.projection;
      if (index && !p) throw new Error("缺少可校验的场景记录");
      if (!index || !p || p.projectId !== projectId || (hash && p.projectHash !== hash)) return;
      const outcome = index.status === "failed" ? "failed" : !p.assertionCount ? "observation"
        : p.expectedRejectionCount ? "expectedRejection" : "passed";
      return { ...p, runId: entry.name, finishedAt: index.finishedAt, ok: index.status === "success", pinned: index.pinned, outcome };
    } catch (e) {
      issues.push({ path: entry.name, reason: e instanceof Error ? e.message : String(e) });
      return;
    }
  });
  if (!readOnly && (changed || Object.keys(prior).length !== Object.keys(current).length)) {
    await writeJsonFile(catalogPath, {
      version: SIMULATOR_RUN_RECORD_VERSION, rows: current, digest: sha256(JSON.stringify(current)),
    }, true);
  }
  lastCatalog = { directory, rows: current };
  const rows = results.filter(row => row !== undefined);
  const latest = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    const previous = latest.get(row.scenarioId);
    if (!previous || Date.parse(row.finishedAt) > Date.parse(previous.finishedAt)
      || (Date.parse(row.finishedAt) === Date.parse(previous.finishedAt) && row.runId > previous.runId)) latest.set(row.scenarioId, row);
  }
  const matches = (history ? rows : [...latest.values()]).filter(r => !page?.phase || r.phase === page.phase)
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt) || b.runId.localeCompare(a.runId, "en"));
  issues.sort((a, b) => a.path.localeCompare(b.path, "en"));
  const counts = { passed: 0, expectedRejection: 0, failed: 0, observation: 0 };
  for (const row of matches) counts[row.outcome as keyof typeof counts]++;
  return { total: matches.length, counts, issueCount: issues.length, issues: issues.slice(0, 10),
    runs: page ? matches.slice(page.offset, page.offset + page.limit) : matches };
}

export async function scenarioState(root: string, run: Awaited<ReturnType<typeof latestScenarioRuns>>["runs"][number]) {
  // 列表只确认文件存在；完整性与记录归属由 run-read 解压验证。
  const evidenceState = run.phase === "load" ? "notRecorded" : await resolveWritableInsideRoot(root,
    ".rwmod/simulator/runs/" + run.runId.slice(0, -5) + "-recording/scenario-evidence.json.gz")
    .then(path => lstat(path)).then(info => info.isFile() && info.size > 0 ? "present" : "invalid")
    .catch((e: NodeJS.ErrnoException) => e.code === "ENOENT" ? "missing" : "unavailable");
  try {
    const current = await loadSimulatorScenarioFile(root, run.scenario);
    return { evidenceState, scenarioState: run.scenarioHash === null ? "unverified" : current.hash === run.scenarioHash ? "unchanged" : "changed", currentScenarioHash: current.hash };
  } catch (e) {
    return { evidenceState, scenarioState: e instanceof SimulatorScenarioError && e.code === "scenario_missing" ? "missing" : "invalid", currentScenarioHash: null };
  }
}

async function recordingFiles(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return [];
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("录制目录不是普通目录");
  const files = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return files.map(entry => {
    if (!entry.isFile() || !/^(?:events-\d+\.jsonl\.gz|scenario-evidence\.json\.gz|start-[\dTZ.-]+-[\da-f-]{36}\.log)$/u.test(entry.name))
      throw new Error("录制目录含非托管文件，保留待复核：" + entry.name);
    return join(path, entry.name);
  });
}

// 同一时刻原地改写等长分段时，文件时间和大小可能完全不变。
async function recordingStamp(path: string) {
  const stamp = await fileStamp(path);
  if (!stamp) throw new Error("录制分段已不存在：" + basename(path));
  const digest = await hashSimulatorSource(path);
  if (stamp !== await fileStamp(path)) throw new Error("读取期间录制分段发生变化：" + basename(path));
  return stamp + "/" + digest;
}

async function recordingStamps(directory: string, expected?: Record<string, string>) {
  const result: Record<string, string> = {};
  for (const path of await recordingFiles(directory)) {
    const stamp = await recordingStamp(path);
    if (expected && stamp !== expected[basename(path)])
      throw new Error("录制分段发生变化，保留待复核：" + basename(path));
    result[basename(path)] = stamp;
  }
  return result;
}

async function removeManagedRunPath(root: string, path: string, expected?: Record<string, string>): Promise<void> {
  if (safeRunArtifactPath(root, path) === undefined) throw new Error(`运行产物越界：${path}`);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("拒绝清理链接");
    if (info.isDirectory() !== path.endsWith("-recording")) throw new Error("运行产物类型发生变化");
    if (info.isDirectory() && safeRunArtifactPath(await realpath(root), await realpath(path)) === undefined) {
      throw new Error(`运行产物实际路径越界：${path}`);
    }
    if (!info.isDirectory()) await rm(path, { force: true });
    else {
      // 仅逐文件清理已识别的录制；并发写入新内容时非空目录会保留。
      for (const file of await recordingFiles(path)) {
        if (expected && (!expected[basename(file)] || await recordingStamp(file) !== expected[basename(file)]))
          throw new Error("录制分段发生变化，保留待复核：" + basename(file));
        await rm(file, { force: true });
      }
      await rmdir(path);
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

async function batchLockBusy(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error("无法核验批次锁");
    const { pid, operation } = JSON.parse(await readFile(path, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1 || operation !== "sim-batch-clean") throw new Error("批次锁元数据无效");
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

async function cleanupSimulatorBatches(
  options: NonNullable<SimulatorRunCleanupOptions["batches"]>, dryRun: boolean, now: number,
  entries: readonly { name: string }[], candidates: readonly { name: string; index: SimulatorRunIndex }[],
) {
  const { root, projectId, maxAgeDays } = options;
  const cutoff = maxAgeDays === undefined ? undefined : now - maxAgeDays * 86_400_000;
  const directory = await resolveWritableInsideRoot(root, ".rwmod/simulator/batches");
  const list = (path: string) => readdir(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return [];
  });
  const files = await list(directory);
  const counts = { stale: 0, active: 0, pinned: 0, writing: 0, unknown: 0 };
  const usage = { ...counts };
  type Status = keyof typeof counts;
  const items: { path: string; bytes: number; status: Status; reason: string }[] = [];
  const planned: { path: string; absolutePaths: string[]; bytes: number; reason: string }[] = [];
  const states = new Map<string, Status>();
  const runArtifact = /^(run-.+?)(?:-recording|(?:\.index)?\.json(?:(?:\..+)?\.tmp)?|\.lock(?:\.recovery)?)$/iu;
  for (const { name } of entries) {
    const match = runArtifact.exec(name);
    if (!match) continue;
    const id = match[1]!.toLowerCase();
    if (/\.(?:lock(?:\.recovery)?|tmp)$/iu.test(name)) states.set(id, "writing");
    else if (!states.has(id)) states.set(id, "unknown");
  }
  for (const { name, index } of candidates) {
    const id = name.toLowerCase();
    if (index.deleting || states.get(id) === "writing") states.set(id, "writing");
    else if (index.pinned) states.set(id, "pinned");
    else if (!index.issue && index.projection?.projectId === projectId) states.set(id, "active");
  }

  const writer = /^(batch-[a-f0-9-]{36})(?:\.json(?:\..+)?\.tmp|(?:\.json)?\.lock(?:\.recovery)?)$/iu;
  const writing = new Set(files.map(path => writer.exec(path)?.[1]?.toLowerCase()).filter(Boolean));
  let totalBytes = 0;
  for (const path of files.sort()) {
    let bytes = 0;
    const report = (status: Status, reason: string) => {
      counts[status]++;
      usage[status] += bytes;
      totalBytes += bytes;
      if (options.details) items.push({ path, bytes, status, reason });
    };
    try {
      const absolute = join(directory, path);
      const info = await lstat(absolute);
      if (!info.isFile()) { report("unknown", "跳过链接或非普通文件"); continue; }
      bytes = info.size;
      const batchId = path.slice(0, -5);
      if (writer.test(path) || writing.has(batchId)) { report("writing", "存在批次临时文件或锁"); continue; }
      if (!path.endsWith(".json") || info.nlink !== 1) { report("unknown", "非独立批次文件"); continue; }
      const names = await readSimulatorBatchReferences(root, projectId, batchId);
      const lockPath = await resolveWritableInsideRoot(root, ".rwmod/locks/sim-" + batchId + ".lock");
      if (await fileStamp(lockPath + ".recovery") || await batchLockBusy(lockPath)) {
        report("writing", "批次正在清理或恢复");
        continue;
      }
      const statuses = new Set(names.map(name => states.get(name.toLowerCase()) ?? "stale"));
      if (statuses.has("writing")) { report("writing", "运行明细正在写入或清理"); continue; }
      if (statuses.has("pinned")) { report("pinned", "存在固定运行记录"); continue; }
      if (statuses.has("active")) { report("active", "仍有运行记录"); continue; }
      if (statuses.size !== 1 || !statuses.has("stale")) { report("unknown", "存在无法核验的记录、索引或录制"); continue; }
      if (cutoff === undefined || !(info.mtimeMs < cutoff)) {
        report("stale", cutoff === undefined ? "明细全部失效，未指定保留天数" : "明细全部失效，批次尚未过期");
        continue;
      }
      if (!dryRun) {
        // Windows 并发 unlink 可能都返回成功，按批次加短锁，在锁内复核关联产物和文件身份。
        const lock = await acquireLockFile(lockPath, "sim-batch-clean", true);
        try {
          const runs = await resolveWritableInsideRoot(root, ".rwmod/simulator/runs");
          // 运行 ID 每次新建，按目录复核新增记录、锁和临时文件，避免逐条创建锁。
          const ids = new Set(names.map(name => name.toLowerCase()));
          const target = await resolveWritableInsideRoot(root, ".rwmod/simulator/batches/" + path);
          if ((await readdir(directory)).some(entry => writer.exec(entry)?.[1]?.toLowerCase() === batchId) ||
              (await list(runs)).some(entry => ids.has(runArtifact.exec(entry)?.[1]?.toLowerCase() ?? ""))) {
            report("writing", "批次或运行明细已变化，保留批次");
            continue;
          }
          if (target !== absolute || await fileStamp(target) !== stampOf(info)) throw new Error("批次已变化，保留待复核");
          await unlink(target);
        } finally { await lock.release(); }
      }
      planned.push({ path, absolutePaths: [absolute], bytes, reason: "expired" });
      report("stale", "明细全部失效且批次已过期");
    } catch (e) {
      report("unknown", e instanceof SyntaxError ? "批次索引 JSON 损坏" : e instanceof Error ? e.message : String(e));
    }
  }
  return {
    counts, usage, totalBytes, ...(options.details && { items }), planned,
    reclaimableBytes: planned.reduce((sum, item) => sum + item.bytes, 0),
    removed: dryRun ? [] : planned.map(item => item.path),
  };
}

export async function cleanupSimulatorRuns(runsDirectory: string, options: SimulatorRunCleanupOptions = {}) {
  const root = resolve(runsDirectory);
  const dryRun = options.dryRun === true;
  if (!dryRun) await mkdir(root, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return [];
  });
  const names = new Set(entries.flatMap(entry => {
    const match = /^(run-.+?)(?:\.index)?\.json$/u.exec(entry.name);
    return match ? [match[1]!] : [];
  }));
  const candidates: { name: string; index: SimulatorRunIndex }[] = [];
  const issues: { path: string; reason: string }[] = [];
  const issue = (path: string, e: unknown) => issues.push({ path, reason: e instanceof Error ? e.message : String(e) });
  const usage = { success: 0, failed: 0, pinned: 0, orphan: 0 };
  await mapWithConcurrency([...names], 8, async name => {
    try {
      let index = await cachedIndex(root, name);
      if (!index) index = await buildIndex(root, name);
      if (!index) { issue(name, "无法识别记录"); return; }
      if (index.issue) issue(name,index.issue);
      if (!index.stamp || (index.deleting && !SimulatorRunProjectionSchema.safeParse(index.projection).success)) {
        issue(name, "缺少原始记录身份，保留待复核"); return;
      }
      if (!index.deleting && index.stamp !== await fileStamp(join(root, name + ".json"))) {
        issue(name, "记录身份变化，保留待复核"); return;
      }
      candidates.push({ name, index });
      usage[index.pinned ? "pinned" : index.status] += index.bytes;
    } catch (e) { issue(name, e); }
  });
  candidates.sort((a, b) => Date.parse(a.index.finishedAt) - Date.parse(b.index.finishedAt) || a.name.localeCompare(b.name, "en"));
  let totalBytes = candidates.reduce((sum, c) => sum + c.index.bytes, 0);
  const now = options.now ?? Date.now();
  // 使用本轮清理前的明细状态，预演与实际回收采用相同口径。
  const batches = options.batches && await cleanupSimulatorBatches(options.batches, dryRun, now, entries, candidates);
  const cutoff = now - (options.maxAgeMs ?? SIMULATOR_RUN_MAX_AGE_MS);
  const limit = options.maxBytes ?? SIMULATOR_RUN_MAX_BYTES;
  const selected = new Map<string, { path: string; absolutePaths: string[]; reason: string; bytes: number }>();
  const active = async () => options.project !== undefined && (await listSimulatorSessions(options.project, false)).some(s => s.running);
  const remove = async (name: string, index: SimulatorRunIndex, reason: string) => {
    if (index.pinned || index.issue || options.protectedRuns?.has(name + ".json")) return;
    const path = name + ".json";
    try {
      const recordPath = join(root, path);
      const recording = join(root, name + "-recording");
      const absolutePaths: string[] = [];
      const indexPath = join(root, name + ".index.json");
      const indexBytes = await runPathSize(indexPath);
      const lock = dryRun ? undefined : await lockSimulatorRun(root, name);
      try {
        const latest = await cachedIndex(root, name);
        if (latest?.pinned) { index.pinned = true; return; }
        if (Boolean(index.deleting) !== Boolean(latest?.deleting) || (latest && latest.stamp !== index.stamp))
          throw new Error("清理状态已变化");
        const current = await buildIndex(root, name, latest);
        if (!current && index.deleting) {
          // 删除顺序为录制、记录、索引。原记录已不存在时只允许收尾索引。
          if (await lstat(recording).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }))
            throw new Error("记录缺失但录制仍在，保留待复核");
        } else {
          if (!current || !current.projection || current.pinned || current.stamp !== index.stamp
            || (index.deleting ? current.bytes > index.bytes : current.bytes !== index.bytes) || current.status !== index.status
            || current.finishedAt !== index.finishedAt || current.hasRecording !== index.hasRecording
            || (index.projection && current.projection.plan?.planHash !== index.projection.plan?.planHash))
            throw new Error(current?.issue ?? "记录发生变化，保留待复核");
          absolutePaths.push(recordPath);
          let stamps;
          if (index.hasRecording) {
            if (await active()) throw new Error("存在活动会话，保留录制待复核");
            if (dryRun && !index.deleting) await recordingFiles(recording);
            else stamps = await recordingStamps(recording, index.deleting ? index.recordingStamps ?? {} : undefined);
            absolutePaths.push(recording);
          }
          if (!dryRun) {
            if (!index.deleting) await saveIndex(root, name, { ...current, deleting: true, ...(stamps && { recordingStamps: stamps }) });
            if (index.hasRecording) await removeManagedRunPath(root, recording, stamps);
            if (await fileStamp(recordPath) !== index.stamp) throw new Error("删除期间记录已被替换");
            await removeManagedRunPath(root, recordPath);
          }
        }
        if (indexBytes) absolutePaths.push(indexPath);
        if (!dryRun) await removeManagedRunPath(root, indexPath);
        selected.set(path, { path, absolutePaths, reason, bytes: (current?.bytes ?? 0) + indexBytes });
      } finally { await lock?.release(); }
      totalBytes -= index.bytes;
    } catch (e) { issue(path, e); }
  };
  for (const { name, index } of candidates) {
    if (index.deleting || Date.parse(index.finishedAt) < cutoff) await remove(name, index, index.deleting ? "interrupted" : "expired");
  }
  const retainedOrphans: { path: string; bytes: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^run-.+-recording$/u.test(entry.name)) continue;
    const name = entry.name.slice(0, -"-recording".length);
    if (names.has(name)) continue;
    const path = join(root, entry.name);
    try {
      const info = await lstat(path);
      const bytes = await runPathSize(path);
      usage.orphan += bytes;
      if (info.mtimeMs < cutoff && /^(?:run-mcp-|run-)\d{4}-\d\d-\d\dT[\d.Z-]+-(?:[a-f0-9]{12}-)?[a-f0-9-]{36}$/u.test(name) && !await active()) {
        await recordingFiles(path);
        if (!dryRun) {
          const lock = await lockSimulatorRun(root, name);
          try {
            const current = await lstat(path);
            if (!current.isDirectory() || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs
              || await fileStamp(join(root, name + ".json")) || await cachedIndex(root, name)) throw new Error("孤立录制已变化");
            await removeManagedRunPath(root, path);
          } finally { await lock.release(); }
        }
        selected.set(entry.name, { path: entry.name, absolutePaths: [path], bytes, reason: "orphan" });
      } else {
        retainedOrphans.push({ path: entry.name, bytes });
        totalBytes += bytes;
      }
    } catch (e) { issue(entry.name, e); }
  }
  for (const { name, index } of candidates) {
    if (totalBytes <= limit) break;
    if (index.status === "success" && !selected.has(name + ".json")) await remove(name, index, "quota");
  }
  const planned = [...selected.values()];
  return {
    ...(batches && { batches }),
    dryRun, usage, issues, planned, reclaimableBytes: planned.reduce((n, item) => n + item.bytes, 0), overQuotaBytes: Math.max(0, totalBytes - limit),
    removed: dryRun ? [] : [...selected.keys()], retainedOrphans, retainedBytes: totalBytes,
    retained: candidates.filter(({ name }) => !selected.has(name + ".json")).map(({ name, index: { projection, stamp, ...index } }) => ({
      path: name + ".json", ...index, reason: index.pinned ? "pinned" : index.issue ? "unverified" : index.status === "failed" ? "failed" : "recent",
      ...(projection?.plan ? { planId: projection.plan.planId, transactionId: projection.plan.transactionId } : {}),
    }))
  };
}

export async function importLocalSimulatorScenario(root: string, input: string) {
  const projectRoot = await realpath(root);
  const legacyRoot = ".rwmod/refactor/";
  const projectPath = normalizeRelativePath(input);
  if (!projectPath.startsWith(legacyRoot) || !/\.rwsim\.json$/iu.test(projectPath)) {
    throw new Error(`来源须是 ${legacyRoot} 下的 .rwsim.json：${input}`);
  }
  const source = await realpath(resolve(projectRoot, projectPath));
  const sourcePath = relative(projectRoot, source).replaceAll("\\", "/");
  if (!sourcePath.startsWith(legacyRoot) || !/\.rwsim\.json$/iu.test(sourcePath)) throw new Error(`旧版场景实际路径越界：${input}`);
  const content = await readFile(source);
  SimulatorScenarioSchema.parse(JSON.parse(content.toString("utf8").replace(/^\uFEFF/u, "")));
  const path = `.rwmod/simulator/scenarios/${projectPath.slice(legacyRoot.length)}`;
  return saveImportedScenario(projectRoot, projectPath, path, content);
}

export async function saveImportedScenario(projectRoot: string, projectPath: string, path: string, content: Buffer) {
  if (!normalizeRelativePath(path).startsWith(".rwmod/simulator/scenarios/") || !/\.rwsim\.json$/iu.test(path)) throw new Error("场景目标路径无效");
  const target = await resolveWritableInsideRoot(projectRoot, path);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    try {
      await link(temporary, target);
      return { source: projectPath, path, imported: true };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (!(await readFile(await resolveWritableInsideRoot(projectRoot, path))).equals(content)) {
        throw new Error(`受管场景已存在且内容不同：${path}`);
      }
      return { source: projectPath, path, imported: false };
    }
  } finally { await rm(temporary, { force: true }); }
}
