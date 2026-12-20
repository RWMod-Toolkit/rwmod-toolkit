import { readFile, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { loadProjectConfig, readSimulatorSession, resolveWritableInsideRoot } from "@rwmod/core";
import { canonicalJson, SIMULATOR_RUN_RECORD_VERSION, type JsonValue } from "@rwmod/schema";
import { CliUsageError, integerOption, option, type ParsedArguments } from "./args.js";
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
  const filter = ["alias", "team", "field", "from-tick", "to-tick", "offset", "limit"].some(k => args.options.has(k));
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
  const data = object(JSON.parse(gunzipSync(await readFile(path)).toString("utf8")));
  if (data["scenarioHash"] !== value.scenario.hash || (data["projectId"] && data["projectId"] !== value.project.id)) {
    throw new CliUsageError("证据与运行记录的场景或项目不匹配");
  }
  const identity = projectIdentity(value, data["projectHash"]);
  const details = { ...meta, effectiveProjectHash: identity.projectHash, recordedProjectHash: identity.recordedProjectHash, hashConflict: identity.hashConflict };
  if (full) return { ...data, ...details, content: "full" };
  if (binding !== undefined) {
    const bindings = object(data["bindings"]);
    if (!Object.hasOwn(bindings, binding)) throw new CliUsageError("未知绑定：" + binding);
    return { ...details, content: "binding", binding, value: bindings[binding] };
  }
  return { ...details, content: "timeline", ...timeline(data, args) };
}
