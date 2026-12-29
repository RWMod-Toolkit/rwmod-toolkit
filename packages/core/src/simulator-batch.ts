import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, sha256, Sha256Schema, SimulatorScenarioSchema, type JsonValue } from "@rwmod/schema";
import { resolveWritableInsideRoot } from "./paths.js";

interface BatchRow {
  scenario: string;
  runId: string | null;
  ok: boolean;
  phase: string | null;
  assertionCount: number;
  expectedRejectionCount: number;
  observationOnly: boolean | null;
  evidenceWritten: boolean;
}

interface BatchSummary {
  projectHash: string;
  jobs: number;
  counts: Record<string, number>;
  timingMs: Record<string, number | null>;
  firstFailure: unknown;
  runs: BatchRow[];
}

function batchPath(root: string, batchId: string) {
  if (!/^batch-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(batchId)) throw new Error("无效批次 ID");
  return resolveWritableInsideRoot(root, ".rwmod/simulator/batches/" + batchId + ".json");
}

export async function saveSimulatorBatch(root: string, projectId: string, summary: BatchSummary,
  publish: (path: string, value: unknown) => Promise<void>) {
  const batchId = "batch-" + randomUUID();
  const path = await batchPath(root, batchId);
  const data = JSON.parse(JSON.stringify({ batchId, projectId, ...summary })) as JsonValue;
  await mkdir(dirname(path), { recursive: true });
  await publish(path, { version: 1, data, digest: sha256(canonicalJson(data)) });
  return batchId;
}

async function readBatchIndex(root: string, projectId: string, batchId: string) {
  const path = await batchPath(root, batchId);
  const envelope = JSON.parse(await readFile(path, "utf8")) ?? {};
  const { version, data, digest } = envelope;
  if (version !== 1 || data?.batchId !== batchId || data.projectId !== projectId ||
      !Array.isArray(data.runs) || sha256(canonicalJson(data)) !== digest) throw new Error("批次索引损坏或项目不符");
  return envelope;
}

function validRunId(value: unknown): value is string {
  return typeof value === "string" && /^run-[a-z0-9.-]+\.json$/iu.test(value) && !/\.index\.json$/iu.test(value);
}

function onlyFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
}

/** 清理必须核实整份索引，不能从分页结果或未写入的记录推断批次已失效。 */
export async function readSimulatorBatchReferences(root: string, projectId: string, batchId: string) {
  const envelope = await readBatchIndex(root, projectId, batchId);
  const data: BatchSummary = envelope.data;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const fields = ["batchId", "projectId", "projectHash", "counts", "jobs", "timingMs", "firstFailure", "runs"];
  const timing = data.timingMs;
  if (Object.keys(envelope).length !== 3 || !onlyFields(data, fields) || !data.runs.length ||
      !Sha256Schema.safeParse(data.projectHash).success || !count(data.jobs) || !data.jobs ||
      !onlyFields(timing, ["project", "inputs", "batchWall", "cumulative"]) ||
      !count(timing["project"]) || !count(timing["batchWall"]) || !count(timing["cumulative"]) ||
      !(timing["inputs"] === null || count(timing["inputs"])))
    throw new Error("批次摘要不完整或包含未知字段");
  const ids = new Set<string>();
  const counts = { passed: 0, failed: 0, observations: 0, assertedPassed: 0, expectedRejections: 0, assertions: 0 };
  const errorFields = ["code", "stepPath", "source"];
  const rowFields = ["runId", "scenario", "ok", "phase", "assertionCount", "expectedRejectionCount", "observationOnly", "evidenceWritten", "error"];
  for (const row of data.runs) {
    if (!onlyFields(row, rowFields) || typeof row.runId !== "string" ||
        !/^run-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-[a-f0-9]{12}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/u.test(row.runId) ||
        ids.has(row.runId) ||
        typeof row.scenario !== "string" || !row.scenario || typeof row.ok !== "boolean" ||
        (row.ok && (row.phase !== null || "error" in row)) ||
        !count(row.assertionCount) || !count(row.expectedRejectionCount) ||
        !(row.observationOnly === null || typeof row.observationOnly === "boolean") || typeof row.evidenceWritten !== "boolean")
      throw new Error("批次含未写入或无法核验的运行明细");
    ids.add(row.runId);
    counts[row.ok ? "passed" : "failed"]++;
    if (row.observationOnly) counts.observations++;
    if (row.ok && row.assertionCount) counts.assertedPassed++;
    counts.assertions += row.assertionCount;
    counts.expectedRejections += row.expectedRejectionCount;
    if (!row.ok) {
      const error = row["error"];
      if (!row.phase || !["load", "startup", "run", "stop", "evidence"].includes(row.phase) ||
          !onlyFields(error, errorFields) || typeof error["code"] !== "string" ||
          ("stepPath" in error && typeof error["stepPath"] !== "string") ||
          ("source" in error && !SimulatorScenarioSchema.shape.stepSources.safeParse([error["source"]]).success))
        throw new Error("批次失败明细无效");
      if (counts.failed !== 1) continue;
      const first = data.firstFailure;
      if (!first || typeof first !== "object" || !("message" in first) || typeof first.message !== "string" ||
          !isDeepStrictEqual(first, { scenario: row.scenario, phase: row.phase, message: first.message, ...error }))
        throw new Error("批次首条失败摘要与明细不符");
    }
  }
  if ((!counts.failed && data.firstFailure !== null) || !isDeepStrictEqual(data.counts, counts))
    throw new Error("批次摘要与明细不符");
  return [...ids].map(id => id.slice(0, -5));
}

/** 仅作只读回查，记录及录制是否仍存在需要单独核验。 */
export async function readSimulatorBatch(root: string, projectId: string, batchId: string, offset = 0, limit = 20) {
  const { data } = await readBatchIndex(root, projectId, batchId);
  const rows: BatchRow[] = data.runs.slice(offset, offset + limit);
  const exists = async (file: string) => {
    const target = await resolveWritableInsideRoot(root, ".rwmod/simulator/runs/" + file);
    return stat(target).then(s => s.isFile() && s.size > 0).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
  };
  const runs = await Promise.all(rows.map(async row => {
    if (row.runId !== null && !validRunId(row.runId)) throw new Error("批次内运行 ID 无效");
    const recordPresent = !!row.runId && await exists(row.runId);
    const evidencePresent = recordPresent && row.evidenceWritten && await exists(row.runId!.slice(0, -5) + "-recording/scenario-evidence.json.gz");
    return { ...row, recordPresent, evidencePresent };
  }));
  return { ...data, runs, total: data.runs.length, offset, nextOffset: offset + runs.length < data.runs.length ? offset + runs.length : null };
}

export function simulatorProjection(value: unknown, fields: readonly string[]) {
  if (!fields.length) return value;
  const paths = [...new Set(fields.flatMap(field => field.split(",")).map(key => key.trim()))];
  if (!paths.length || paths.length > 64 || paths.some(path => !/^[\w-]+(?:\.[\w-]+){0,7}$/u.test(path)))
    throw new Error("字段投影需要 1 到 64 个点分字段名");
  const data = JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>;
  const result: Record<string, JsonValue> = Object.create(null);
  for (const path of paths) {
    let current: JsonValue = data;
    for (const key of path.split(".")) {
      if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) throw new Error("缺少字段：" + path);
      current = (current as Record<string, JsonValue>)[key]!;
    }
    result[path] = current;
  }
  const required = ["runId", "batchId", "sessionId", "epoch", "tick", "truncated", "nextOffset", "missingParents",
    "depthLimited", "intervention", "sample", "hashConflict", "content"];
  if (Array.isArray(data["columns"]) && paths.some(path => path === "items" || path.startsWith("items.")))
    required.push("columns", "unitColumns", "units", "sections", "paths", "changeColumns");
  for (const key of required)
    if (Object.hasOwn(data, key)) result[key] = data[key]!;
  return result;
}
