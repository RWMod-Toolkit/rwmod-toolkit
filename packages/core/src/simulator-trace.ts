import { readFile, readdir, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  sha256,
  SimulatorEventSchema,
  SimulatorEventChainQuerySchema,
  SimulatorSessionIdSchema,
  type SimulatorEventChainQuery,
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
export function decodeSimulatorValue(path: string, value: unknown, memoryType?: string): unknown {
  const memory = path.startsWith("/modRuntime/");
  if (memory && typeof value === "object" && value !== null && !Array.isArray(value)) {
    if (Object.hasOwn(value, "valueBits")) return decodeSimulatorValue(path + "/valueBits", object(value)["valueBits"]);
    return object(value)["value"];
  }
  const element = memoryType === "numberArray" && /\/value\/\d+$/u.test(path);
  if (memory && !element && !path.endsWith("/valueBits")) return value;
  if (typeof value !== "string" || !/^[0-9a-f]{1,16}$/iu.test(value)) return;
  const double = memory && !element || /\/customResources\/[^/]+$|^\/teams\/[^/]+\/(?:credits|energy)Bits$/u.test(path);
  if (!double && ((!element && !/^\/units\/[^/]+\/(?:x|y|z|direction|health|maxHealth|armor|shield|maxShield|energy|maxEnergy|buildProgress|experience|moveSpeed|maxTurnSpeed|attackRange|shootDamageMultiplier)Bits$/u.test(path)) || value.length > 8)) return;
  const bytes = Buffer.from(value.padStart(double ? 16 : 8, "0"), "hex");
  const n = double ? bytes.readDoubleBE() : bytes.readFloatBE();
  return Number.isFinite(n) ? n : String(n);
}

const maxEvents = 16384;
const bytes = 64 * 1024 * 1024;

async function readRecordedFile(root: string, name: string, digest?: string) {
  const path = await resolveWritableInsideRoot(root, name);
  const info = await stat(path);
  if (!info.isFile() || info.size > bytes) throw new Error("运行文件超出读取范围");
  const data = await readFile(path);
  if (digest !== undefined && sha256(data) !== digest) throw new Error("录制分段摘要不匹配");
  return name.endsWith(".gz") ? gunzipSync(data, { maxOutputLength: bytes }) : data;
}

export async function readSimulatorEventLog(root: string, dir: string, evidence: Record<string, unknown>) {
  const files = (await readdir(await resolveWritableInsideRoot(root, dir)))
    .filter(n => /^events-\d+\.jsonl\.gz$/u.test(n)).sort();
  const manifest = evidence["eventSegments"];
  const segments = new Map<string, string>();
  if (manifest !== undefined) {
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("录制分段清单无效");
    for (const [name, digest] of Object.entries(manifest)) {
      if (!/^events-\d+\.jsonl\.gz$/u.test(name) || typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
        throw new Error("录制分段清单无效");
      segments.set(name, digest);
    }
    for (const name of files) if (!segments.has(name)) throw new Error("录制清单中没有事件分段：" + name);
  }
  const events: SimulatorEvent[] = [];
  const seen = new Map<string, SimulatorEvent>();
  const missingSegments = files.some((file, i) => Number(/^events-(\d+)/u.exec(file)?.[1]) !== i + 1) ||
    (manifest !== undefined && files.length !== segments.size);
  let truncated = false, total = 0, duplicates = 0;
  const append = (raw: unknown) => {
    const event = SimulatorEventSchema.parse(raw);
    const key = event.epoch + "/" + event.recordId;
    const prior = seen.get(key);
    if (prior) {
      if (!isDeepStrictEqual(prior, event))
        throw new Error("同一录制内事件标识冲突：" + event.recordId);
      duplicates++;
      return;
    }
    seen.set(key, event);
    events.push(event);
  };
  for (const name of files) {
    const buffer = await readRecordedFile(root, dir + "/" + name, segments.get(name)).catch((cause: NodeJS.ErrnoException) => {
      throw Object.assign(new Error("无法读取事件分段 " + dir + "/" + name + "：" + cause.message, { cause }), {
        code: cause.code ?? "RWMOD_SIMULATOR_RECORDING_INVALID",
      });
    });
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
      try {
        append(JSON.parse(line));
      } catch (cause) {
        throw new Error("事件分段记录损坏 " + dir + "/" + name + "：" + (cause instanceof Error ? cause.message : String(cause)), { cause });
      }
    }
    if (truncated) break;
  }
  // 独立逻辑追踪会额外合入事件，不能用这些事件补足丢失的主录制分段。
  if (typeof evidence["eventCount"] === "number" && events.length < evidence["eventCount"]) truncated = true;
  if (Array.isArray(evidence["stateTimeline"])) {
    const frames = evidence["stateTimeline"].map(object);
    const deltas = events.filter(event => event.eventType === "state.delta");
    if (deltas.length < frames.length - 1) truncated = true;
    // 旧录制允许缺段，已读取的状态增量仍须按顺序匹配时间线。失败后引擎可能继续推进。
    if (manifest === undefined && frames.length > 1 && frames.every(frame => typeof frame["stateHash"] === "string")) {
      const last = object(evidence["eventMetrics"])["lastCursor"];
      let i = 1;
      for (const event of deltas) {
        if (typeof last === "number" && event.sequence > last) break;
        const delta = object(event.payload);
        while (i < frames.length && (frames[i]!["epoch"] !== event.epoch || frames[i]!["tick"] !== event.tick ||
          frames[i - 1]!["stateHash"] !== delta["fromHash"] || frames[i]!["stateHash"] !== delta["toHash"])) i++;
        if (i === frames.length) throw new Error("事件分段与状态时间线不符：" + event.recordId);
        i++;
      }
    }
  }
  const captured = Array.isArray(evidence["logicEvents"]) ? evidence["logicEvents"] : [];
  for (const raw of captured.slice(0, 8192)) append(raw);
  return {
    events, duplicates, eventFiles: files.length,
    truncated: truncated || missingSegments || (!files.length && captured.length > 0) ||
      captured.length > 8192 || evidence["logicTruncated"] === true,
  };
}

export async function readSimulatorRecording(root: string, id: string, projectId: string) {
  if (!/^run-[a-zA-Z0-9_.-]+\.json$/u.test(id) || id.length > 255) throw new Error("场景运行记录名无效");
  const file = (name: string) => ".rwmod/simulator/runs/" + name;
  const run = SimulatorScenarioRunRecordSchema.parse(JSON.parse((await readRecordedFile(root, file(id))).toString("utf8")));
  if (run.project.id !== projectId) throw new Error("记录与当前项目不匹配");
  const dir = file(id.slice(0, -5) + "-recording");
  const buffer = await readRecordedFile(root, dir + "/scenario-evidence.json.gz").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
  const evidence = buffer ? object(JSON.parse(buffer.toString("utf8"))) : {};
  const sessionId = object(run.result)["sessionId"] ?? run.evidence?.sessionId;
  if (sessionId && buffer && evidence["sessionId"] !== sessionId) throw new Error("运行记录与证据会话不一致");
  if (
    Object.keys(evidence).length &&
    (evidence["scenarioHash"] !== run.scenario.hash || (evidence["projectId"] && evidence["projectId"] !== projectId))
  )
    throw new Error("场景证据与记录不匹配");
  const hashConflict = [run.plan?.afterProjectHash, object(run.result)["projectHash"], evidence["projectHash"]]
    .some(hash => typeof hash === "string" && hash !== run.project.hash);
  return { ...await readSimulatorEventLog(root, dir, evidence), evidence, projectHash: run.project.hash, sessionId, hashConflict };
}

export function simulatorEventOutcome(event: SimulatorEvent) {
  const p = object(event.payload);
  switch (event.eventType) {
    case "logic.sound":
      return typeof p["outcome"] === "string" ? p["outcome"] : "unobserved";
    case "logic.condition":
      if (typeof p["result"] !== "boolean") return p["reason"] ? "notEvaluated" : "unobserved";
      // isLocked 为真会阻断，不能统一把 false 当拒绝。
      if (p["reason"]) return "conditionRejected";
      return /^isLocked/u.test(String(p["branch"] ?? event.source.key)) === p["result"] ? "conditionRejected" : "conditionPassed";
    case "logic.queue.result":
      if (p["accepted"] === false) return "notScheduled";
      if (p["accepted"] !== true) return "unobserved";
      return p["operation"] === "cancel" ? "cancelled" : "queued";
    case "logic.action.end":
      if (p["reason"] === "requireConditionalFalse") return "conditionRejected";
      return p["handled"] === true && !p["reason"] ? "executed" : "executionNotConfirmed";
  }
  return undefined;
}

type EventRow = SimulatorEvent & {
  relation?: string | null;
  distance?: number;
  linkedParentId?: string | null;
  parent?: { action?: string | undefined };
};

/** 精简页保留证据编号，来源和单位按本页字典索引。 */
export function compactSimulatorEvents(events: EventRow[]) {
  const units: unknown[] = [], sections: string[] = [], paths: string[] = [];
  const ids = new Map<string, number>();
  function intern<T>(list: T[], value: T | null | undefined) {
    if (value == null) return null;
    const key = (list === units ? "unit:" : list === sections ? "section:" : "path:") + JSON.stringify(value);
    if (!ids.has(key)) ids.set(key, list.push(value) - 1);
    return ids.get(key)!;
  }
  const rows = events.map(event => {
    const unit = (u: SimulatorEvent["actor"]) => intern(units, u && [event.epoch, u.id, u.type, u.teamId]);
    const p = object(event.payload);
    const path = event.source.path ?? (typeof p["unitPath"] === "string" ? p["unitPath"] : undefined);
    const changes = Array.isArray(p["changes"]) ? p["changes"] : undefined;
    return {
      tick: event.tick, eventType: event.eventType, actor: unit(event.actor), target: unit(event.target),
      recordId: event.recordId, parent: event.linkedParentId ?? event.parentCauseId, relation: event.relation,
      distance: event.distance, outcome: simulatorEventOutcome(event), reason: p["reason"],
      section: intern(sections, event.source.section ?? event.source.action ?? event.parent?.action),
      path: intern(paths, path), key: event.source.key,
      changes: changes?.slice(0, 64).map(raw => {
        const row = object(raw);
        return [intern(paths, String(row["path"])), row["before"], row["after"]];
      }),
      changesTruncated: changes ? changes.length > 64 || p["truncated"] === true : undefined,
    };
  });
  const columns = (Object.keys(rows[0] ?? {}) as (keyof typeof rows[number])[]).filter(k => rows.some(r => r[k] != null));
  return {
    columns, items: rows.map(r => columns.map(k => r[k] ?? null)),
    ...(units.length ? { unitColumns: ["epoch", "id", "type", "teamId"], units } : {}),
    ...(sections.length ? { sections } : {}), ...(paths.length ? { paths } : {}),
    ...(columns.includes("changes") ? { changeColumns: ["path", "before", "after"] } : {}),
  };
}

export function simulatorEventChain(
  data: Record<string, unknown>, log: Awaited<ReturnType<typeof readSimulatorEventLog>>, input: SimulatorEventChainQuery,
) {
  const query = SimulatorEventChainQuerySchema.parse(input);
  const { runId, eventId, direction, depth, offset, limit, compact } = query;
  const epoch = Number(eventId.split(":")[1]);
  const sessionId = SimulatorSessionIdSchema.parse(data["sessionId"]);
  const events = log.events.filter(e => e.epoch === epoch).sort((a, b) => a.sequence - b.sequence);
  const lookup = new Map<string, SimulatorEvent>();
  const schedules = new Map<string, SimulatorEvent | null>();
  for (const event of events) {
    if (event.recordId !== `event:${epoch}:${event.sequence}` || lookup.has(event.recordId))
      throw new Error("事件标识与记录不符或重复：" + event.recordId);
    lookup.set(event.recordId, event);
    if (event.commandId && event.eventType === "command.scheduled") {
      schedules.set(event.commandId, schedules.has(event.commandId) ? null : event);
    }
  }
  const parents = new Map<SimulatorEvent, SimulatorEvent>();
  const children = new Map<SimulatorEvent, SimulatorEvent[]>();
  const missing = new Map<SimulatorEvent, string>();
  for (const event of events) {
    const command = !event.parentCauseId && event.commandId &&
      (event.eventType === "command.executed" || event.eventType === "command.failed") ? event.commandId : null;
    const ref = event.parentCauseId ?? command;
    if (!ref) continue;
    const parent = command ? schedules.get(command) : lookup.get(ref);
    if (!parent || parent.sequence >= event.sequence ||
        (parent.rootCauseId && event.rootCauseId && parent.rootCauseId !== event.rootCauseId)) {
      missing.set(event, ref);
      continue;
    }
    parents.set(event, parent);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(event);
  }

  // 只沿起点的祖先和后代展开；向上走过的父事件不能再切向兄弟分支。
  const start = lookup.get(eventId);
  const queue = start ? [{ event: start, distance: 0 }] : [];
  let depthLimited = false, missingParents = 0;
  for (const { event, distance } of queue) {
    if (missing.has(event)) missingParents++;
    const parent = distance <= 0 && direction !== "downstream" ? parents.get(event) : undefined;
    const descendants = distance >= 0 && direction !== "upstream" ? children.get(event) ?? [] : [];
    if (Math.abs(distance) === depth) {
      depthLimited ||= !!parent || !!descendants.length;
      continue;
    }
    if (parent) queue.push({ event: parent, distance: distance - 1 });
    for (const child of descendants) queue.push({ event: child, distance: distance + 1 });
  }
  const page = queue.slice(offset, offset + limit).map(({ event, distance }) => ({
    ...event, distance, outcome: simulatorEventOutcome(event),
    linkedParentId: parents.get(event)?.recordId ?? null,
    relation: missing.has(event) ? "parentMissing" : parents.has(event) ? event.parentCauseId ? "direct" : "command" : null,
  }));
  return {
    content: "eventChain", runId, sessionId, epoch, eventId, direction, depth,
    intervention: data["intervention"] ?? "unknown", sample: start ? "observed" : "missing",
    truncated: log.truncated, missingParents, depthLimited,
    total: queue.length, offset, nextOffset: offset + page.length < queue.length ? offset + page.length : null,
    ...(compact ? compactSimulatorEvents(page) : { items: page }),
  };
}

export async function readSimulatorEventChain(project: string, input: SimulatorEventChainQuery) {
  const query = SimulatorEventChainQuerySchema.parse(input);
  const loaded = await loadProjectConfig(project);
  const log = await readSimulatorRecording(loaded.root, query.runId, loaded.config.projectId);
  if (!log.sessionId || log.sessionId !== log.evidence["sessionId"]) throw new Error("无法核对运行记录与证据的会话身份");
  return { ...simulatorEventChain(log.evidence, log, query), hashConflict: log.hashConflict };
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
  const lookup = new Map(all.map((e) => [e.epoch + "/" + e.recordId, e]));
  const deltas = new Map<string, unknown[]>();
  const merge = (key: string, changes: unknown[]) => {
    const rows = deltas.get(key) ?? [];
    for (const change of changes) rows.push(change);
    deltas.set(key, rows);
  };
  for (const e of all)
    if (e.eventType === "state.delta") {
      const changes = object(e.payload)["changes"];
      if (Array.isArray(changes)) merge(e.epoch + "/" + e.tick, changes);
    }
  const recorded = new Set(deltas.keys());
  if (Array.isArray(evidence["stateTimeline"]))
    for (const row of evidence["stateTimeline"]) {
      const frame = object(row);
      const key = frame["epoch"] + "/" + frame["tick"];
      if (!recorded.has(key) && Array.isArray(frame["changes"])) merge(key, frame["changes"]);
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
    const parent = e.parentCauseId ? lookup.get(e.epoch + "/" + e.parentCauseId) : undefined;
    const changes = id
      ? (deltas.get(e.epoch + "/" + e.tick) ?? []).filter((v) => {
          const path = object(v)["path"];
          return (
            typeof path === "string" &&
            ["/units/" + id, "/modRuntime/" + id, "/teams/" + team].some((p) => path === p || path.startsWith(p + "/"))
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
    ? await readSimulatorRecording(loaded.root, query.runId, loaded.config.projectId)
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
