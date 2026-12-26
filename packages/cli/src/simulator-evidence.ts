import { readFile, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import {
  compactSimulatorEvents, loadProjectConfig, readSimulatorEventLog, readSimulatorSession, resolveWritableInsideRoot,
  simulatorEventChain, simulatorEventOutcome,
} from "@rwmod/core";
import { canonicalJson, SIMULATOR_RUN_RECORD_VERSION, type JsonValue, type SimulatorEvent } from "@rwmod/schema";
import { CliUsageError, integerOption, option, optionValues, type ParsedArguments } from "./args.js";
import { cachedIndex, parseRun, projectIdentity } from "./simulator-runs.js";

type ObjectValue = Record<string, JsonValue>;
function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
}

function decoded(path: string, value: unknown, memoryType?: string): unknown {
  const memory = path.startsWith("/modRuntime/");
  if (memory && typeof value === "object" && value !== null && !Array.isArray(value)) {
    if (Object.hasOwn(value, "valueBits")) return decoded(path + "/valueBits", object(value)["valueBits"]);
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

function timeline(data: ObjectValue, args: ParsedArguments) {
  const alias = option(args, "alias");
  const team = option(args, "team");
  if ((alias === undefined) === (team === undefined)) throw new CliUsageError("请选择 --alias 或 --team");
  const aliases = object(data["aliases"]);
  if (alias !== undefined && !Object.hasOwn(aliases, alias)) throw new CliUsageError("未知单位别名：" + alias);
  if (team !== undefined && !/^-?\d+$/u.test(team)) throw new CliUsageError("队伍 ID 须为整数");
  const id = alias === undefined ? team : aliases[alias];
  const field = option(args, "field")?.replace(/^\/+/u, "");
  const memory = alias !== undefined && (field === "variables" || field?.startsWith("variables/"));
  const prefix = (alias === undefined ? "/teams/" : memory ? "/modRuntime/" : "/units/") + id;
  const variable = memory && field?.split("/")[1];
  const variablePath = variable ? prefix + "/variables/" + variable : undefined;
  let memoryType: string | undefined;
  const descend = (value: JsonValue | undefined, suffix: string) => {
    for (const raw of suffix.split("/")) {
      const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
      value = (value as ObjectValue)[key];
    }
    return value;
  };
  const wanted = field ? prefix + "/" + field : prefix;
  const number = (key: string, initial: number) => integerOption(args, key, initial, { min: 0, max: 2147483647 });
  const start = number("from-tick", 0), end = number("to-tick", 2147483647);
  if (start > end) throw new CliUsageError("起始 Tick 必须小于或等于结束 Tick");
  const offset = number("offset", 0), limit = integerOption(args, "limit", 50, { min: 1, max: 500 });
  const changes = [];
  let lastChange;
  let total = 0, seen = false, removedAt: number | null = null;
  const frames = data["stateTimeline"];
  if (!Array.isArray(frames)) throw new CliUsageError("录制未包含状态时间线");
  for (const item of frames) {
    const frame = object(item), tick = frame["tick"], rows = frame["changes"];
    if (typeof tick !== "number" || !Array.isArray(rows)) continue;
    for (const row of rows) {
      const c = object(row), path = c["path"];
      if (typeof path !== "string" || (path !== prefix && !path.startsWith(prefix + "/"))) continue;
      if (path === prefix && c["after"] === null) removedAt = tick;
      if (variablePath) {
        const typePath = variablePath + "/type";
        if (path === typePath || typePath.startsWith(path + "/")) {
          const type = (v: JsonValue | undefined) => path === typePath ? v : descend(v, typePath.slice(path.length + 1));
          const observed = type(c["after"]) ?? type(c["before"]);
          memoryType = typeof observed === "string" ? observed : undefined;
        }
      }
      if (path !== wanted && !path.startsWith(wanted + "/") && !wanted.startsWith(path + "/")) continue;
      let before = c["before"], after = c["after"];
      if (wanted.startsWith(path + "/")) {
        const suffix = wanted.slice(path.length + 1);
        before = descend(before, suffix);
        after = descend(after, suffix);
        if (before === undefined && after === undefined) continue;
      }
      seen = true;
      if (tick < start || tick > end || before === after) continue;
      const key = path.length < wanted.length ? wanted : path;
      const beforeValue = decoded(key, before, memoryType), afterValue = decoded(key, after, memoryType);
      lastChange = { tick, path: key, before: before ?? null, after: after ?? null, beforeValue, afterValue,
        ...(memory ? { memoryType: memoryType ?? (key.endsWith("/valueBits") ? "number" : null) } : {}),
        ...(typeof beforeValue === "number" && typeof afterValue === "number" ? { delta: afterValue - beforeValue } : {}) };
      if (total++ >= offset && changes.length < limit) changes.push(lastChange);
    }
  }
  return {
    alias, team, id, field, removedAt, fieldObserved: seen, total, offset, limit, changes,
    ...(lastChange && field ? { lastChange } : {})
  };
}

const openingKeys = ["projectId", "projectHash", "dependencyHash", "engineBuildHash", "map", "seed", "noNukes",
  "aiDifficulty", "mode", "tick", "gameTimeMillis", "teamsHash", "unitsHash", "rngHash", "initialStateHash"] as const;

function openingFields(value: unknown) {
  // 会话登记含本地凭据，只取允许公开的开局字段。
  const data = object(value), opening = object(data["opening"]);
  return Object.fromEntries(openingKeys.map(key => [key, opening[key] ?? data[key] ?? null]));
}

function compareOpening(left: unknown, right: unknown) {
  const a = openingFields(left), b = openingFields(right);
  const missing = openingKeys.filter(key => a[key] == null || b[key] == null);
  const field = openingKeys.find(key => a[key] !== b[key]);
  return { comparable: !field && missing.length === 0, missing,
    firstDifference: field ? { field, before: a[field], after: b[field] } : null };
}

export async function openingReport(project: string, names: readonly string[]) {
  if (names.length < 1 || names.length > 2) throw new CliUsageError("sim opening 需要一个或两个会话 ID 或运行记录名");
  const loaded = await loadProjectConfig(project);
  const items = await Promise.all(names.map(async name => {
    if (!name.startsWith("run-")) return { name, ...openingFields(await readSimulatorSession(project, name)) };
    if (!/^run-[^/\\:]+\.json$/u.test(name) || name.endsWith(".index.json")) throw new CliUsageError("运行记录必须是 run-*.json 文件名");
    const root = await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/runs");
    const record = object(await readRun(root, name.slice(0, -5), { flags: new Set(), options: new Map(), positionals: [] }));
    const summary = record["result"] ?? record["evidence"];
    if (!summary) throw new CliUsageError("运行记录缺少开局证据：" + name);
    return { name, ...openingFields(summary) };
  }));
  return { items, ...(items.length === 2 ? { comparison: compareOpening(items[0], items[1]) } : {}) };
}

export function batchEvidence(value: unknown) {
  const data = object(value);
  const frames = data["stateTimeline"];
  const assertions = data["assertions"];
  const failed = Array.isArray(assertions) && assertions.find(row => object(row)["passed"] === false);
  const firstFailure = failed ? object(failed) : null;
  const recentChanges = [];
  if (firstFailure && Array.isArray(frames)) {
    const ids = firstFailure["unitIds"];
    for (let i = frames.length - 1; i >= 0 && recentChanges.length < 8; i--) {
      const frame = object(frames[i]), changes = frame["changes"];
      if (!Array.isArray(changes)) continue;
      for (const row of changes) {
        const change = object(row), path = change["path"];
        if (typeof path !== "string") continue;
        const match = /^\/(modRuntime|units|teams)\/(\d+)(?:\/(variables|customResources|healthBits|shieldBits)(?:\/.*)?)?$/u.exec(path);
        if (!match || (match[1] !== "teams" && Array.isArray(ids) && ids.length && !ids.includes(match[2]!))) continue;
        const preview = (v: JsonValue | undefined) => {
          const text = JSON.stringify(v ?? null);
          return text.length > 256 ? { truncated: true, excerpt: text.slice(0, 256) } : v ?? null;
        };
        recentChanges.push({ tick: frame["tick"], path, before: preview(change["before"]), after: preview(change["after"]) });
        if (recentChanges.length >= 8) break;
      }
    }
  }
  return {
    intervention: data["intervention"] ?? null,
    inputVerification: data["inputVerification"] ?? null,
    checkpointCount: Array.isArray(frames) ? frames.length : 0,
    startTick: data["startTick"] ?? null, endTick: data["endTick"] ?? null, finalStateHash: data["stateHash"] ?? null,
    ...(firstFailure ? { firstFailure, recentChanges } : {}),
  };
}

export async function compareRuns(runs: string, names: readonly string[], selected: readonly string[]) {
  const [a, b] = await Promise.all(names.map(async name => {
    const data = object(await readRun(runs, name.slice(0, -5), { flags: new Set(["full"]), options: new Map(), positionals: [] }));
    if (data["content"] !== "full") throw new CliUsageError("缺少对照证据：" + name);
    return data;
  }));
  if (!a || !b) throw new CliUsageError("需要两份运行记录");
  const fields = ["projectId", "effectiveProjectHash", "scenarioHash", "engineBuildHash", "dependencyHash", "map", "seed", "noNukes", "aiDifficulty"];
  const different = (left: ObjectValue, right: ObjectValue, key: string) =>
    !Object.hasOwn(left, key) || !Object.hasOwn(right, key) || canonicalJson(left[key]!) !== canonicalJson(right[key]!);
  const inputs = fields.filter(key => different(a, b, key) || a[key] == null || b[key] == null)
    .map(field => ({ field, before: a[field] ?? null, after: b[field] ?? null }));
  const initialStateEqual = !!a["initialStateHash"] && !different(a, b, "initialStateHash");
  const left = object(a["bindings"]), right = object(b["bindings"]);
  const keys = new Set(selected.length ? selected : [...Object.keys(left), ...Object.keys(right)].sort());
  const observed = (bindings: ObjectValue) => Object.fromEntries(Object.entries(bindings).map(([key, value]) =>
    [key, Object.hasOwn(object(value), "value") ? object(value)["value"]! : value]));
  const first = observed(left), second = observed(right);
  const bindings = [...keys].filter(key => different(first, second, key)).map(name => ({
    name, before: first[name] ?? null, after: second[name] ?? null,
    ...(typeof first[name] === "number" && typeof second[name] === "number" ? { delta: second[name] - first[name] } : {}), missing: [!Object.hasOwn(left, name), !Object.hasOwn(right, name)],
  }));
  const assertionsPassed = [a, b].map(data => {
    const rows = data["assertions"];
    return Array.isArray(rows) && rows.length ? rows.every(item => object(item)["passed"] === true) : null;
  });
  const outcomes = (rows?: JsonValue) => Array.isArray(rows) ? rows.map(item => {
    const { unitIds: _, ...result } = object(item);
    return result;
  }) : null;
  const assertionsEqual = canonicalJson(outcomes(a["assertions"])) === canonicalJson(outcomes(b["assertions"]));
  const verified = [a, b].every(data => data["inputVerification"] === "host-isolated"
    && Array.isArray(data["stateTimeline"]) && object(data["stateTimeline"][0])["stateHash"] === data["initialStateHash"]
    && data["consistencyProofAvailable"] === true && !data["hashConflict"]);
  const opening = compareOpening(a, b);
  return { runs: names, inputs, opening, sources: [a["sources"] ?? null, b["sources"] ?? null],
    verified, comparable: verified && !inputs.length && initialStateEqual && !opening.firstDifference, initialStateEqual,
    initialStateHashes: [a["initialStateHash"] ?? null, b["initialStateHash"] ?? null],
    assertionsPassed, assertionsEqual, bindings,
    bindingMetadataChanges: [...keys].filter(key => !different(first, second, key) && different(left, right, key)),
    firstDifference: inputs[0]?.field ?? opening.firstDifference?.field ??
      (!initialStateEqual ? "initialStateHash" : !assertionsEqual ? "assertions" : bindings[0]?.name ?? null) };
}

function runtimeSamples(data: ObjectValue, unit: string, epoch: number | undefined, start: number, end: number) {
  const samples = Object.entries(object(data["bindings"])).flatMap(([binding, raw]) => {
    const v = object(raw), tick = v["tick"];
    if (v["unitId"] !== unit || typeof tick !== "number" || tick < start || tick > end ||
      (epoch !== undefined && v["epoch"] !== epoch) || !Array.isArray(v["waypoints"])) return [];
    const queue = Array.isArray(v["actionQueue"]) ? v["actionQueue"] : null;
    return [{ binding, tick, epoch: v["epoch"], waypoint: v["waypoints"][0] ?? null,
      queued: queue?.length ?? null, queueInProgress: queue?.filter(entry => {
        const progress = object(entry)["progress"];
        return typeof progress === "number" && progress >= 0 && progress < 1;
      }).slice(0, 8), transportUnitIds: v["transportUnitIds"], attackTargetUnitId: v["attackTargetUnitId"] }];
  }).sort((a, b) => a.tick - b.tick);
  return { total: samples.length, items: samples.slice(0, 32).map((item, i) => {
    const last = samples[i - 1];
    if (!last || last.epoch !== item.epoch || last.tick === item.tick || !last.waypoint ||
      canonicalJson(item.waypoint) === canonicalJson(last.waypoint)) return item;
    const replaced = object(item.waypoint)["type"] !== object(last.waypoint)["type"];
    return { ...item, since: last.binding, change: !item.waypoint ? "waypointCleared" : replaced ? "waypointReplaced" : "waypointChanged" };
  }) };
}

export function eventReport(data: ObjectValue, log: Awaited<ReturnType<typeof readSimulatorEventLog>>, args: ParsedArguments) {
  const metrics = option(args, "view") === "metrics", changes = args.flags.has("changes-only");
  const alias = option(args, "alias"), id = option(args, "unit-id");
  if (id !== undefined && alias !== undefined) throw new CliUsageError("请选择 --alias 或 --unit-id");
  const unit = alias === undefined ? id : object(data["aliases"])[alias];
  if ((id !== undefined || alias !== undefined) && (typeof unit !== "string" || !/^\d+$/u.test(unit))) {
    throw new CliUsageError("未知别名或无效单位 ID");
  }
  const action = option(args, "action-id"), types = new Set(optionValues(args, "event-type"));
  if (changes && (metrics || action !== undefined || types.size)) {
    throw new CliUsageError("--changes-only 仅用于时间线状态变化，不能与行动或事件类型组合");
  }
  const number = (key: string, initial: number) => integerOption(args, key, initial, { min: 0, max: 2147483647 });
  const start = number("from-tick", 0), end = number("to-tick", 2147483647);
  if (start > end) throw new CliUsageError("起始 Tick 必须小于或等于结束 Tick");
  const epoch = args.options.has("epoch") ? number("epoch", 0) : undefined;
  const offset = number("offset", 0), limit = integerOption(args, "limit", 50, { min: 1, max: 500 });
  const events = log.events.sort((a, b) => a.epoch - b.epoch || a.sequence - b.sequence);
  const epochs = [...new Set(events.map(e => e.epoch))];
  if (alias !== undefined && epochs.length > 1) throw new CliUsageError("多 epoch 记录请按 --epoch 和 --unit-id 查询");
  const lookup = new Map<string, SimulatorEvent>(), chain = new Set<string>();
  const groups = new Map<string, { epoch: number; eventType: string; count: number; firstTick: number; lastTick: number; fields: Set<string> }>();
  const items = [];
  const compactItems: Parameters<typeof compactSimulatorEvents>[0] = [];
  let selected = 0, missingParents = 0;
  for (const event of events) {
    const { epoch: generation, tick, eventType, actor, target, source, parentCauseId } = event;
    if (epoch !== undefined && generation !== epoch) continue;
    const key = generation + "/" + event.recordId, parentKey = generation + "/" + parentCauseId;
    const parent = parentCauseId ? lookup.get(parentKey) : undefined;
    lookup.set(key, event);
    const payload = object(event.payload);
    const byUnit = !unit || unit === actor?.id || unit === target?.id || unit === payload["unitId"] || unit === payload["targetUnitId"];
    if (action !== undefined) {
      if (byUnit && [source.action, source.section, payload["actionId"]].includes(action) ||
        (parent && chain.has(parentKey))) chain.add(key);
      else continue;
    } else if (!byUnit && eventType !== "state.delta") continue;
    if (tick < start || tick > end || (types.size && !types.has(eventType))) continue;
    if (changes && eventType !== "state.delta") continue;
    let rows: JsonValue[] | undefined;
    if (eventType === "state.delta") {
      if (!metrics && !changes && !types.has(eventType)) continue;
      const raw = payload["changes"];
      rows = Array.isArray(raw) ? raw.filter(row => {
        const c = object(row), path = c["path"];
        if (typeof path !== "string" || c["before"] === c["after"]) return false;
        const parts = path.split("/");
        return unit ? (parts[1] === "units" || parts[1] === "modRuntime") && parts[2] === unit :
          !changes || (path !== "/tick" && path !== "/gameTimeMillis");
      }) : [];
      if ((changes || unit) && !rows.length) continue;
    }
    if (parentCauseId && !parent) missingParents++;
    selected++;
    if (metrics) {
      const groupId = generation + "/" + eventType;
      const group = groups.get(groupId) ?? { epoch: generation, eventType, count: 0, firstTick: tick, lastTick: tick, fields: new Set<string>() };
      group.count++;
      group.lastTick = tick;
      for (const field of Object.keys(payload)) group.fields.add(field);
      groups.set(groupId, group);
    } else if (selected > offset && items.length < limit) {
      const value = rows ? { changes: rows.slice(0, 64).map(row => {
        const c = object(row), path = String(c["path"]);
        return { ...c, beforeValue: decoded(path, c["before"]), afterValue: decoded(path, c["after"]) };
      }), changedCount: rows.length, truncated: rows.length > 64 } : event.payload;
      const item = { ...event, payload: value, outcome: simulatorEventOutcome(event),
        relation: parent ? "direct" : parentCauseId ? "parentMissing" : null,
        ...(parent ? { parent: { recordId: parent.recordId, eventType: parent.eventType, tick: parent.tick,
          unitId: parent.actor?.id, action: parent.source.action } } : {}) };
      items.push(item);
      if (args.flags.has("compact")) compactItems.push({ ...item,
        payload: rows ? { changes: rows.slice(0, 64), truncated: rows.length > 64 } : event.payload });
    }
  }
  if (metrics) for (const { fields, ...group } of [...groups.values()].slice(offset, offset + limit)) {
    items.push({ ...group, payloadFields: [...fields].sort() });
  }
  const total = metrics ? groups.size : selected;
  const sample = !events.length ? "missing" : selected ? "observed" : "unobserved";
  if (args.flags.has("compact")) return {
    content: "eventTimeline", sessionId: data["sessionId"] ?? null, intervention: data["intervention"] ?? "unknown",
    truncated: log.truncated, missingParents, sample, total, offset, nextOffset: offset + items.length < total ? offset + items.length : null,
    ...compactSimulatorEvents(compactItems),
  };
  return {
    content: metrics ? "eventMetrics" : "eventTimeline", sessionId: data["sessionId"] ?? null, epochs,
    intervention: data["intervention"] ?? "unknown", eventFiles: log.eventFiles, duplicates: log.duplicates,
    truncated: log.truncated, missingParents, logicObserved: events.some(e => e.eventType.startsWith("logic.") &&
      e.tick >= start && e.tick <= end && (epoch === undefined || epoch === e.epoch)),
    observedEvents: selected, sample,
    total, offset, nextOffset: offset + items.length < total ? offset + items.length : null, items,
    ...(!metrics && typeof unit === "string" ? { runtimeSamples: runtimeSamples(data, unit, epoch, start, end) } : {}),
    note: "仅 direct 为直接因果。同刻状态和绑定是线索。缺失时补采 logicTrace、unitRuntime 或资源变化。队列已接收不代表已执行，生命净变化不能推算伤害或治疗总量。",
  };
}

export async function readRun(runs: string, name: string, args: ParsedArguments) {
  const raw = object(JSON.parse(await readFile(await resolveWritableInsideRoot(runs, name + ".json"), "utf8")));
  if (typeof raw["schemaVersion"] === "string" && raw["schemaVersion"] !== SIMULATOR_RUN_RECORD_VERSION) {
    throw new CliUsageError("运行记录版本不匹配，原始文件保留在 runs 目录：" + raw["schemaVersion"]);
  }
  const record = parseRun(raw);
  if (!record.success) throw new CliUsageError("运行记录损坏或版本不兼容");
  const current = await cachedIndex(runs, name);
  if (current?.deleting) throw new CliUsageError("记录正在删除");
  const binding = option(args, "binding");
  const view = option(args, "view");
  if (view !== undefined && !["metrics", "timeline", "chain"].includes(view)) throw new CliUsageError("--view 应为 timeline、metrics 或 chain");
  if (args.flags.has("compact") && view !== "timeline" && view !== "chain")
    throw new CliUsageError("--compact 仅支持事件时间线或因果链");
  if (view !== "chain" && ["event-id", "direction", "depth"].some(k => args.options.has(k)))
    throw new CliUsageError("--event-id、--direction、--depth 需要 --view chain");
  const eventId = option(args, "event-id");
  const direction = option(args, "direction") ?? "both";
  if (view === "chain" && (!eventId || !/^event:(0|[1-9]\d{0,9}):[1-9]\d{0,15}$/u.test(eventId)))
    throw new CliUsageError("--view chain 需要 --event-id event:<epoch>:<sequence>");
  if (direction !== "both" && direction !== "upstream" && direction !== "downstream")
    throw new CliUsageError("--direction 应为 upstream、downstream 或 both");
  if (view === "chain" && (args.flags.has("changes-only") ||
      ["alias", "unit-id", "action-id", "event-type", "from-tick", "to-tick"].some(k => args.options.has(k))))
    throw new CliUsageError("因果链请按事件编号、方向与深度查询");
  if (!view && (args.flags.has("changes-only") || ["unit-id", "epoch", "event-type", "action-id"].some(k => args.options.has(k)))) {
    throw new CliUsageError("事件筛选需要 --view timeline 或 metrics");
  }
  if (view && (args.options.has("team") || args.options.has("field"))) throw new CliUsageError("按队伍或字段读取请去掉 --view");
  const filter = !!view || ["alias", "team", "field", "from-tick", "to-tick", "offset", "limit"].some(k => args.options.has(k));
  const full = args.flags.has("full");
  if (Number(full) + Number(filter) + Number(binding !== undefined) > 1) throw new CliUsageError("请选择 --full、--binding 或时间线筛选");
  const value = record.data;
  const path = await resolveWritableInsideRoot(runs, name + "-recording/scenario-evidence.json.gz");
  const exists = value.phase !== "load" && await stat(path).then(s => s.isFile()).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return false;
  });
  const meta = {
    runId: name + ".json", recordType: value.phase === "load" ? "loadFailure" : "run", phase: value.phase ?? null,
    evidenceAvailable: exists, missingReason: exists ? null : value.phase === "load" ? "load" : value.evidencePath ? "missing" : "notRecorded"
  };
  if (!full && !filter && binding === undefined) return { ...value, ...meta, pinned: current?.pinned ?? value.pinned, ...projectIdentity(value) };
  if (!exists) return { ...meta, ...projectIdentity(value), content: "unavailable", error: value.error };
  let data: ObjectValue;
  try {
    data = object(JSON.parse(gunzipSync(await readFile(path)).toString("utf8")));
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? "RWMOD_SIMULATOR_EVIDENCE_INVALID";
    throw Object.assign(new Error("无法读取运行证据 " + name + "-recording/scenario-evidence.json.gz，请检查文件是否完整", { cause }), {
      code, details: { runId: meta.runId, artifact: "scenario-evidence.json.gz" },
    });
  }
  if (data["scenarioHash"] !== value.scenario.hash || (data["projectId"] && data["projectId"] !== value.project.id)) {
    throw new CliUsageError("证据与运行记录的场景或项目不匹配");
  }
  const identity = projectIdentity(value, data["projectHash"]);
  const details = { ...meta, effectiveProjectHash: identity.projectHash, recordedProjectHash: identity.recordedProjectHash, hashConflict: identity.hashConflict };
  if (full) return { ...data, ...details, content: "full" };
  if (view === "chain" && eventId) {
    const epoch = integerOption(args, "epoch", Number(eventId.split(":")[1]), { min: 0, max: 2147483647 });
    if (epoch !== Number(eventId.split(":")[1])) throw new CliUsageError("事件编号与 epoch 不匹配");
    const sessionId = object(value.result)["sessionId"] ?? object(value.evidence)["sessionId"];
    if (!sessionId || sessionId !== data["sessionId"]) throw new CliUsageError("无法核对运行记录与证据的会话身份");
    const chain = simulatorEventChain(data, await readSimulatorEventLog(runs, name + "-recording", data), {
      runId: meta.runId, eventId, direction, epoch, compact: args.flags.has("compact"),
      depth: integerOption(args, "depth", 8, { min: 1, max: 64 }),
      offset: integerOption(args, "offset", 0, { min: 0, max: 2147483647 }),
      limit: integerOption(args, "limit", 50, { min: 1, max: 500 }),
    });
    return { ...chain, hashConflict: identity.hashConflict };
  }
  if (view === "timeline" && args.flags.has("compact"))
    return { runId: meta.runId, hashConflict: identity.hashConflict, ...eventReport(data, await readSimulatorEventLog(runs, name + "-recording", data), args) };
  if (view) return { ...details, ...eventReport(data, await readSimulatorEventLog(runs, name + "-recording", data), args) };
  if (binding !== undefined) {
    const bindings = object(data["bindings"]);
    if (!Object.hasOwn(bindings, binding)) throw new CliUsageError("未知绑定：" + binding);
    return { ...details, content: "binding", binding, value: bindings[binding] };
  }
  return { ...details, content: "timeline", ...timeline(data, args) };
}
