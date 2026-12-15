import { readFile, readdir, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import {
  SimulatorEventSchema,
  SimulatorScenarioRunRecordSchema,
  type SimulatorLogicRead,
  type SimulatorEvent,
} from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { resolveEffective } from "./effective.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { scanProject } from "./scan.js";
import { SimulatorRemoteError } from "./simulator-client.js";
import { readSimulatorInputs } from "./simulator-inputs.js";
import type { SimulatorSession } from "./simulator-operation.js";
import type { ProjectIndex } from "./types.js";

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const maxEvents = 16384;
const bytes = 64 * 1024 * 1024;

async function recording(root: string, id: string, projectId: string) {
  const file = (name: string) => resolveWritableInsideRoot(root, ".rwmod/simulator/runs/" + name);
  const json = async (name: string, gz = false) => {
    const path = await file(name);
    const info = await stat(path);
    if (!info.isFile() || info.size > bytes) throw new Error("运行文件超出读取范围");
    const data = await readFile(path);
    return gz ? gunzipSync(data, { maxOutputLength: bytes }) : data;
  };
  const run = SimulatorScenarioRunRecordSchema.parse(JSON.parse((await json(id)).toString("utf8")));
  if (run.project.id !== projectId) throw new Error("记录与当前项目不匹配");
  const dir = id.slice(0, -5) + "-recording";
  const names = (await readdir(await file(dir))).sort();
  const evidence = names.includes("scenario-evidence.json.gz")
    ? object(JSON.parse((await json(dir + "/scenario-evidence.json.gz", true)).toString("utf8")))
    : {};
  if (
    Object.keys(evidence).length &&
    (evidence["scenarioHash"] !== run.scenario.hash || (evidence["projectId"] && evidence["projectId"] !== projectId))
  )
    throw new Error("场景证据与记录不匹配");
  const events: SimulatorEvent[] = [];
  let truncated = false,
    total = 0;
  for (const name of names.filter((n) => /^events-\d+\.jsonl\.gz$/u.test(n))) {
    const buffer = await json(dir + "/" + name, true);
    total += buffer.length;
    if (total > bytes) {
      truncated = true;
      break;
    }
    for (const line of buffer.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      if (events.length >= maxEvents) {
        truncated = true;
        break;
      }
      events.push(SimulatorEventSchema.parse(JSON.parse(line)));
    }
    if (truncated) break;
  }
  const captured = Array.isArray(evidence["logicEvents"]) ? evidence["logicEvents"] : [];
  const seen = new Set(events.map((e) => e.recordId));
  for (const raw of captured.slice(0, 8192)) {
    const event = SimulatorEventSchema.parse(raw);
    if (!seen.has(event.recordId)) {
      events.push(event);
      seen.add(event.recordId);
    }
  }
  return {
    events,
    truncated: truncated || captured.length > 8192 || evidence["logicTruncated"] === true,
    evidence,
    projectHash: run.project.hash,
  };
}

async function live(root: string, session: SimulatorSession, timeoutMs: number) {
  const status = await session.execute("trace", { kind: "logic", action: "status" }, { timeoutMs });
  if (status.kind !== "logic") throw new Error("当前模拟器未提供逻辑追踪");
  const events: SimulatorEvent[] = [];
  let truncated = status.exhausted;
  for (const trace of [true, false]) {
    let cursor = trace ? status.traceCursor : status.eventsCursor;
    const read = async (start?: number) => {
      const payload = { ...(start === undefined ? {} : { cursor: start }), limit: 1000 };
      return trace
        ? session.execute("trace", { kind: "events", ...payload }, { timeoutMs })
        : session.execute("events", payload, { timeoutMs });
    };
    for (let page = 0; page < 8; page++) {
      // 场景确认可靠事件或跟踪环形缓冲回收时，从最早保留位置继续，明确标记缺口。
      const data = await read(cursor).catch((error) => {
        if (!(error instanceof SimulatorRemoteError) || error.code !== "cursor_expired") throw error;
        truncated = true;
        return read();
      });
      if (!("items" in data) || "pathId" in data) throw new Error("事件页类型错误");
      events.push(...data.items);
      if (!data.hasMore) break;
      if (page === 7 || data.nextCursor <= cursor) {
        truncated = true;
        break;
      }
      cursor = data.nextCursor;
    }
  }
  const inputs = await readSimulatorInputs(root, session.registration.sessionId).catch((error) => {
    if (error.code !== "simulator_input_missing") throw error;
    return undefined;
  });
  return {
    events,
    truncated,
    evidence: { traceStatus: status } as Record<string, unknown>,
    projectHash: inputs?.refreshed ? undefined : (inputs?.snapshotProjectHash ?? session.registration.projectHash),
  };
}

function explain(
  index: ProjectIndex | undefined,
  events: SimulatorEvent[],
  query: SimulatorLogicRead,
  evidence: Record<string, unknown>,
) {
  const configs = new Map<string, ReturnType<typeof resolveEffective>>();
  const aliases = Object.entries(object(evidence["aliases"]));
  const bindings = Object.entries(object(evidence["bindings"]));
  const all = events.sort((a, b) => a.sequence - b.sequence);
  const selected = all.filter((e) => {
    const p = object(e.payload);
    return (
      e.eventType !== "state.delta" &&
      (!query.unitId || e.actor?.id === query.unitId || e.target?.id === query.unitId) &&
      (!query.actionId ||
        p["actionId"] === query.actionId ||
        e.source.action === query.actionId ||
        e.source.section === query.actionId) &&
      (!query.rootCauseId || query.rootCauseId === (e.rootCauseId ?? e.recordId)) &&
      e.tick >= (query.fromTick ?? 0) &&
      e.tick <= (query.toTick ?? Infinity)
    );
  });
  const page = selected.slice(query.offset, query.offset + query.limit);
  const lookup = new Map(all.map((e) => [e.recordId, e]));
  const deltas = new Map<string, unknown[]>();
  for (const e of all)
    if (e.eventType === "state.delta") {
      const changes = object(e.payload)["changes"];
      if (Array.isArray(changes)) deltas.set(e.epoch + "/" + e.tick, changes);
    }
  if (Array.isArray(evidence["stateTimeline"]))
    for (const row of evidence["stateTimeline"]) {
      const frame = object(row);
      if (Array.isArray(frame["changes"])) deltas.set(frame["epoch"] + "/" + frame["tick"], frame["changes"]);
    }
  const origins = (event: SimulatorEvent) => {
    const { section, key } = event.source;
    const unit = event.actor?.type ?? object(event.payload)["unitType"];
    if (!index || !section || !unit) return undefined;
    const leaf = object(event.payload)["unitPath"];
    const paths = index.symbols
      .filter((s) => s.kind === "unit" && s.name === unit && (!leaf || s.path === leaf))
      .map((s) => s.path);
    if (paths.length !== 1) return undefined;
    const path = paths[0]!;
    if (!configs.has(path)) configs.set(path, resolveEffective(index, path));
    const result = configs.get(path)!;
    const prop = result.properties.find(
      (p) => p["section"].toLowerCase() === section.toLowerCase() && p["key"].toLowerCase() === key?.toLowerCase(),
    );
    if (prop)
      return {
        unitPath: path,
        path: prop.sourcePath,
        section: prop.sourceSection,
        key: prop.sourceKey,
        value: prop.value.slice(0, 1024),
        range: prop.range,
      };
    const src = result.sections.find((s) => s.name.toLowerCase() === section.toLowerCase());
    return src ? { unitPath: path, path: src.path, section: src.name, range: src.range } : undefined;
  };
  const items = page.map((e) => {
    const id = e.actor?.id,
      team = e.actor?.teamId;
    const parent = e.parentCauseId ? lookup.get(e.parentCauseId) : undefined;
    const changes = id
      ? (deltas.get(e.epoch + "/" + e.tick) ?? []).filter((v) => {
          const path = object(v)["path"];
          return (
            typeof path === "string" &&
            ["/units/" + id, "/teams/" + team].some((p) => path === p || path.startsWith(p + "/"))
          );
        })
      : [];
    const payload = JSON.stringify(e.payload);
    return {
      ...e,
      payload: payload.length > 4096 ? { truncated: true, preview: payload.slice(0, 4096) } : e.payload,
      aliases: aliases.filter(([, v]) => v === id).map(([k]) => k),
      boundAs: bindings
        .filter(([, value]) => {
          const v = object(value);
          return (
            v["recordId"] === e.recordId ||
            (id !== undefined && v["unitId"] === id) ||
            (!!e.commandId && v["commandId"] === e.commandId)
          );
        })
        .map(([key]) => key)
        .slice(0, 32),
      parent: parent
        ? { recordId: parent.recordId, eventType: parent.eventType, tick: parent.tick, action: parent.source.action }
        : undefined,
      effectiveSource: origins(e),
      ...(changes.length
        ? {
            sameTick: {
              count: changes.length,
              changes: changes
                .slice(0, 8)
                .map((v) => (JSON.stringify(v).length <= 512 ? v : { path: object(v)["path"], truncated: true })),
            },
          }
        : {}),
    };
  });
  return {
    total: selected.length,
    nextOffset: query.offset + items.length < selected.length ? query.offset + items.length : null,
    items,
    bindings: bindings.slice(0, 100).map(([key]) => key),
    traceStatus: evidence["traceStatus"],
    logicObserved: events.some((e) => e.eventType.startsWith("logic.")),
    evidenceNote: "parentCauseId 与 rootCauseId 是引擎记录。sameTick 仅表示同刻变化。缺少观测记录不能证明条件为假。",
  };
}

export async function readSimulatorLogic(
  project: string,
  query: SimulatorLogicRead,
  session?: SimulatorSession,
  timeoutMs = 5000,
) {
  const loaded = await loadProjectConfig(project);
  if (!query.runId && !session) throw new Error("实时读取需要仿真会话");
  if (session && session.registration.projectId !== loaded.config.projectId) throw new Error("会话与项目不匹配");
  const data = query.runId
    ? await recording(loaded.root, query.runId, loaded.config.projectId)
    : await live(loaded.root, session!, timeoutMs);
  const index =
    data.events.some((e) => e.source.section) && data.projectHash ? await scanProject(loaded.configPath) : undefined;
  const matched =
    !!index &&
    index.projectHash === data.projectHash &&
    data.evidence["inputVerification"] !== "mismatch" &&
    (!data.evidence["projectHash"] || data.evidence["projectHash"] === data.projectHash);
  return {
    runId: query.runId,
    projectHash: data.projectHash,
    sourceVerified: matched,
    truncated: data.truncated,
    ...explain(matched ? index : undefined, data.events, query, data.evidence),
  };
}
