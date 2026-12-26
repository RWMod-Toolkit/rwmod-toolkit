import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalJson, sha256, type JsonValue } from "@rwmod/schema";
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

/** 仅作只读回查，记录及录制是否仍存在需要单独核验。 */
export async function readSimulatorBatch(root: string, projectId: string, batchId: string, offset = 0, limit = 20) {
  const path = await batchPath(root, batchId);
  const { version, data, digest } = JSON.parse(await readFile(path, "utf8"));
  if (version !== 1 || data?.batchId !== batchId || data.projectId !== projectId ||
      !Array.isArray(data.runs) || sha256(canonicalJson(data)) !== digest) throw new Error("批次索引损坏或项目不符");
  const rows: BatchRow[] = data.runs.slice(offset, offset + limit);
  const exists = async (file: string) => {
    const target = await resolveWritableInsideRoot(root, ".rwmod/simulator/runs/" + file);
    return stat(target).then(s => s.isFile() && s.size > 0).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
  };
  const runs = await Promise.all(rows.map(async row => {
    if (row.runId !== null && !/^run-[a-z0-9.-]+\.json$/iu.test(row.runId)) throw new Error("批次内运行 ID 无效");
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
