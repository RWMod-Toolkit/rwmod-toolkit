import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  BalanceSchema, BreakpointSchema, ProfileSchema, ReplaySchema, SimulatorEventSchema, SimulatorStateDeltaPayloadSchema,
  sha256, type SimulatorEvent,
} from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { openSimulatorSession, type SimulatorOperationInput, type SimulatorSession } from "./simulator-operation.js";
import { readSimulatorSession } from "./simulator-session.js";
import { startSimulatorSession } from "./simulator-process.js";
import { replayHtml } from "./simulator-replay.js";
import { decodeSimulatorValue, readSimulatorRecording } from "./simulator-trace.js";

type Session = Pick<SimulatorSession, "execute">;
type Probe = Extract<SimulatorOperationInput<"battle_probe">, {action: "start"}>;
type Request = Omit<Probe, "id" | "action" | "expectedEpoch" | "expectedTick">;

async function observe(session: Session, request: Request, waitMs: number, signal?: AbortSignal) {
  const id = randomUUID();
  const budget = AbortSignal.timeout(waitMs);
  const io = { signal: signal ? AbortSignal.any([signal, budget]) : budget, timeoutMs: Math.min(waitMs, 30000) };
  const initial = await session.execute("status", {}, io);
  if (initial.mode === "gui" || !initial.paused || initial.stepRemaining !== 0 || initial.failed || initial.eventBackpressured)
    throw new Error("战斗观测需要已暂停、无待处理步进和事件背压的正常无头会话");
  let sent = false;
  try {
    const clean = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined)) as Request;
    let result = await session.execute("battle_probe", { ...clean, action: "start", id,
      expectedEpoch: initial.epoch, expectedTick: initial.tick }, { ...io, onSent: () => { sent = true; } });
    sent = true;
    for (;;) {
      if (result.id !== id || result.mode !== request.mode || result.epoch !== initial.epoch || result.startTick !== initial.tick ||
          result.tick < initial.tick || result.tick > initial.tick + request.count) throw new Error("观测回执与请求不一致");
      if (result.done) break;
      await delay(15, undefined, { signal: io.signal });
      result = await session.execute("battle_probe", { action: "read", id }, io);
    }
    sent = false;
    if (!result.stateHash || !result.reason || result.reason === "cancelled") throw new Error("观测已取消或未正常结束");
    return { ...result, ticks: result.tick - initial.tick, initialStateHash: initial.stateHash };
  } catch (error) {
    if (sent) {
      // 只取消本次请求，避免误停另一个客户端随后启动的观测。
      try {
        await session.execute("battle_probe", { action: "cancel", id }, { timeoutMs: 5000 });
      } catch (cancelError) {
        throw new AggregateError([error, cancelError], String(error) + "。无法确认观测已取消，请检查会话状态：" + String(cancelError));
      }
    }
    throw error;
  }
}

export function profileSimulator(session: Session, input: unknown, waitMs = 60000, signal?: AbortSignal) {
  const { ticks, ...query } = ProfileSchema.parse(input);
  return observe(session, { mode: "profile", count: ticks, ...query }, waitMs, signal);
}

export function breakSimulator(session: Session, input: unknown, waitMs = 60000, signal?: AbortSignal) {
  const q = BreakpointSchema.parse(input);
  return observe(session, { mode: q.death ? "death" : q.action ? "action" : q.resource ? "resource" : "event",
    selector: q.action ?? q.resource ?? q.event, count: q.ticks, unitId: q.unitId }, waitMs, signal);
}

const maxBytes = 64 * 1024 * 1024;
const battleDir = ".rwmod/simulator/battles/";

async function saveBattle(root: string, session: SimulatorSession, metadata: object, signal?: AbortSignal) {
  const items: SimulatorEvent[] = [];
  let cursor = 0, size = 0;
  for (;;) {
    const page = await session.execute("events", { cursor, limit: 100 }, { timeoutMs: 30000, ...(signal && { signal }) });
    size += Buffer.byteLength(JSON.stringify(page.items));
    if (size > maxBytes || items.length + page.items.length > 50000) throw new Error("录制超过 64 MiB 或 50000 条事件，请缩短对战");
    items.push(...page.items);
    if (!page.hasMore) break;
    if (page.nextCursor <= cursor) throw new Error("事件游标未推进");
    cursor = page.nextCursor;
  }
  const content = Buffer.from(JSON.stringify({ metadata, items }));
  if (content.length > maxBytes) throw new Error("录制超过 64 MiB");
  const bytes = gzipSync(content);
  const runId = "battle-" + sha256(bytes) + ".json.gz";
  await publish(root, runId, bytes);
  return runId;
}

async function publish(root: string, name: string, bytes: Buffer) {
  const path = await resolveWritableInsideRoot(root, battleDir + name);
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx", flush: true });
    await link(temp, path).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST" || (await stat(path)).size !== bytes.length || !(await readFile(path)).equals(bytes)) throw e;
    });
  } finally { await rm(temp, { force: true }); }
  return path;
}

type Balance = ReturnType<typeof BalanceSchema.parse>;
async function duel(project: string, localConfigPath: string, q: Balance, round: number, waitMs: number, signal?: AbortSignal) {
  const { root, config } = await loadProjectConfig(project);
  const seed = q.seed + Math.floor(round / 2), swapped = round % 2 === 1;
  const started = await startSimulatorSession(project, {
    localConfigPath, startPaused: true, seed, ...(q.map && { map: q.map }), timeoutMs: waitMs,
  });
  const session = openSimulatorSession(await readSimulatorSession(project, started.sessionId));
  const io = { timeoutMs: 30000, ...(signal && { signal }) };
  try {
    signal?.throwIfAborted();
    const spawn = (unitType: string, teamId: number) => session.execute("spawn", {
      unitType, teamId, x: q.x + (teamId ? 1 : -1) * q.distance / 2, y: q.y, direction: teamId ? 180 : 0,
    }, io);
    const a = await spawn(swapped ? q.right : q.left, 0);
    const b = await spawn(swapped ? q.left : q.right, 1);
    if (!a.alive || !b.alive || a.teamId !== 0 || b.teamId !== 1) throw new Error("出生失败或队伍不符");
    const status = await session.execute("status", {}, io);
    for (const [unit, target] of [[a,b], [b,a]] as const) {
      await session.execute("command", { clientId: "balance", clientSequence: unit.teamId, targetTick: status.tick + 1,
        command: { kind: "attack", teamId: unit.teamId, unitIds: [unit.unitId], targetUnitId: target.unitId,
          queued: false, clearExistingOrders: true } }, io);
    }
    const result = await observe(session, { mode: "duel", leftId: swapped ? b.unitId : a.unitId,
      rightId: swapped ? a.unitId : b.unitId, count: q.ticks }, waitMs, signal);
    const { left, right } = result;
    if (!left || !right || result.executedOrders !== 2) throw new Error("对战指令未全部执行或缺少对战统计");
    const outcome = left.alive === right.alive ? left.alive ? "timeout" : "draw" : left.alive ? "left" : "right";
    const metadata = { projectId: config.projectId, projectHash: session.registration.projectHash,
      dependencyHash: session.registration.dependencyHash, engineBuildHash: session.registration.engineBuildHash,
      map: status.map, seed, swapped, leftType: q.left, rightType: q.right, leftId: left.unitId, rightId: right.unitId,
      x: q.x, y: q.y, distance: q.distance, tickLimit: q.ticks,
      startTick: result.startTick, endTick: result.tick, initialStateHash: result.initialStateHash, stateHash: result.stateHash };
    const runId = q.record ? await saveBattle(root, session, metadata, signal) : undefined;
    return { round: round + 1, ...metadata, ticks: result.ticks, outcome, left, right, ...(runId && { runId }) };
  } finally {
    await session.execute("control", { action: "stop" }, { timeoutMs: 10000 });
  }
}

export async function balanceSimulator(project: string, localConfigPath: string, input: unknown, waitMs = 60000, signal?: AbortSignal) {
  const q = BalanceSchema.parse(input);
  const trials: Awaited<ReturnType<typeof duel>>[] = [];
  for (let i = 0; i < q.rounds; i++) {
    signal?.throwIfAborted();
    const trial = await duel(project, localConfigPath, q, i, waitMs, signal);
    const first = trials[0];
    if (first && (first.projectHash !== trial.projectHash || first.engineBuildHash !== trial.engineBuildHash ||
        first.dependencyHash !== trial.dependencyHash || first.map !== trial.map)) throw new Error("批次期间模组、依赖、地图或引擎发生变更，停止合并统计");
    trials.push(trial);
  }
  const count = (outcome: string) => trials.filter(t => t.outcome === outcome).length;
  const stats = (side: "left" | "right") => {
    const total = (key: "damage" | "incoming" | "teamCreditDelta") =>
      trials.reduce((sum, t) => sum + t[side][key], 0);
    const damage = total("damage");
    const costs = new Map<string, number>();
    for (const trial of trials) {
      const { custom, ...base } = trial[side].price;
      for (const [key, value] of Object.entries(base)) if (value > 0) costs.set(key, (costs.get(key) ?? 0) + value);
      for (const { resourceName, amount } of custom) if (amount > 0) costs.set(resourceName, (costs.get(resourceName) ?? 0) + amount);
    }
    return { unitType: q[side], wins: count(side), winRate: count(side) / trials.length,
      meanDamage: damage / trials.length, meanIncoming: total("incoming") / trials.length,
      efficiency: [...costs].map(([resource, cost]) => ({ resource, meanPrice: cost / trials.length, damagePerUnit: damage / cost })),
      meanTeamCreditDelta: total("teamCreditDelta") / trials.length };
  };
  return { rounds: trials.length, draws: count("draw"), timeouts: count("timeout"), left: stats("left"), right: stats("right"), trials };
}

type Row = Record<string, unknown>;
const object = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};

async function loadReplay(root: string, projectId: string, id: string) {
  if (id.startsWith("run-")) {
    const log = await readSimulatorRecording(root, id, projectId);
    if (!log.eventFiles || log.truncated || log.hashConflict) throw new Error("场景录制不完整或项目哈希冲突，无法可靠回放");
    const e = log.evidence;
    return { metadata: { projectId, projectHash: log.projectHash, map: e["map"], seed: e["seed"],
      engineBuildHash: e["engineBuildHash"], initialStateHash: e["initialStateHash"], scenarioHash: e["scenarioHash"] } as Row,
      events: log.events };
  }
  const path = await resolveWritableInsideRoot(root, battleDir + id);
  const info = await stat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error("录制文件超出读取限制");
  const bytes = await readFile(path);
  if (id !== "battle-" + sha256(bytes) + ".json.gz") throw new Error("对战录制哈希不符");
  const file = object(JSON.parse(gunzipSync(bytes, { maxOutputLength: maxBytes }).toString("utf8")));
  const metadata = object(file["metadata"]);
  if (metadata["projectId"] !== projectId || !Array.isArray(file["items"]) || file["items"].length > 50000)
    throw new Error("对战记录格式或项目不符");
  const events = SimulatorEventSchema.array().parse(file["items"]);
  const deltas = events.filter(e => e.eventType === "state.delta");
  if (!deltas.some(e => e.tick === metadata["startTick"] && object(e.payload)["toHash"] === metadata["initialStateHash"]))
    throw new Error("对战缺少初始状态");
  if (object(deltas.at(-1)?.payload)["toHash"] !== metadata["stateHash"] ||
      deltas.at(-1)?.tick !== metadata["endTick"]) throw new Error("对战未录制到终局");
  return { metadata, events };
}

interface Frame { epoch: number; tick: number; events: SimulatorEvent[] }

function replayFrames(events: SimulatorEvent[]) {
  const frames = new Map<string, Frame>();
  let lastHash: string | undefined, lastEpoch: number | undefined;
  for (const event of events.sort((a,b) => a.sequence - b.sequence)) {
    if (event.eventType === "session.event_overflow" || event.eventType === "session.recording_failed")
      throw new Error("录制存在事件丢失，无法可靠回放");
    if (event.eventType === "state.delta") {
      const delta = SimulatorStateDeltaPayloadSchema.parse(event.payload);
      if (lastEpoch === event.epoch && lastHash !== delta.fromHash) throw new Error("录制状态链中断：" + event.recordId);
      lastEpoch = event.epoch;
      lastHash = delta.toHash;
    }
    if (event.phase === "load" || event.phase === "session" || event.phase === "trace") continue;
    const key = event.epoch + "/" + event.tick;
    if (!frames.has(key)) frames.set(key, { epoch: event.epoch, tick: event.tick, events: [] });
    frames.get(key)!.events.push(event);
  }
  if (!frames.size) throw new Error("录制中没有可回放的战斗事件");
  return frames;
}

function changes(event: SimulatorEvent) {
  const data = object(event.payload)["changes"];
  return Array.isArray(data) ? data.map(item => {
    const c = object(item), path = String(c["path"]);
    return { ...c, path, beforeValue: decodeSimulatorValue(path, c["before"]), afterValue: decodeSimulatorValue(path, c["after"]) };
  }) : [];
}

function difference(a: Frame | undefined, b: Frame | undefined) {
  if (!a || !b) return { kind: "missingFrame", missing: a ? "after" : "before" };
  for (let i = 0; i < Math.max(a.events.length, b.events.length); i++) {
    const left = a.events[i], right = b.events[i];
    const ids = { index: i, before: left?.recordId ?? null, after: right?.recordId ?? null };
    if (!left || !right || left.eventType !== right.eventType) return { ...ids, kind: "eventType",
      beforeType: left?.eventType ?? null, afterType: right?.eventType ?? null };
    if (left.eventType === "state.delta") {
      const l = object(left.payload), r = object(right.payload);
      if (l["toHash"] === r["toHash"] && l["fromHash"] === r["fromHash"] && isDeepStrictEqual(l["changes"], r["changes"])) continue;
      const one = changes(left), two = changes(right);
      let j = 0;
      while (j < one.length && j < two.length && isDeepStrictEqual(one[j], two[j])) j++;
      return { ...ids, kind: "state", beforeChange: one[j] ?? null, afterChange: two[j] ?? null,
        beforeHash: l["toHash"], afterHash: r["toHash"] };
    }
    for (const key of ["actor", "target", "source", "payload"] as const) {
      if (!isDeepStrictEqual(left[key], right[key])) return { ...ids, kind: key, eventType: left.eventType,
        beforeValue: left[key], afterValue: right[key] };
    }
  }
  return null;
}

function describe(frame: Frame) {
  const list = frame.events;
  const updates = list.filter(e => e.eventType === "state.delta");
  const fields = updates.flatMap(changes).filter(change => !["/tick", "/gameTimeMillis"].includes(String(change["path"])));
  const actions = list.filter(e => e.eventType !== "state.delta");
  return { epoch: frame.epoch, tick: frame.tick, stateHash: object(updates.at(-1)?.payload)["toHash"] ?? null,
    eventCount: actions.length, events: actions.slice(0, 20).map(e => ({ recordId: e.recordId, eventType: e.eventType,
      actor: e.actor?.id, target: e.target?.id, source: e.source })), changeCount: fields.length, changes: fields.slice(0, 20),
    truncated: fields.length > 20 || actions.length > 20 };
}

export async function replaySimulator(project: string, input: unknown) {
  const q = ReplaySchema.parse(input);
  const { root, config } = await loadProjectConfig(project);
  const a = await loadReplay(root, config.projectId, q.runId);
  const b = q.against ? await loadReplay(root, config.projectId, q.against) : undefined;
  const left = replayFrames(a.events), right = b ? replayFrames(b.events) : undefined;
  const frames = new Map([...left, ...(right ?? [])]);
  const keys = [...frames.keys()].filter(k => {
    const f = frames.get(k)!;
    return (q.epoch === undefined || f.epoch === q.epoch) && f.tick >= q.fromTick && (q.toTick === undefined || f.tick <= q.toTick);
  }).sort((x,y) => frames.get(x)!.epoch - frames.get(y)!.epoch || frames.get(x)!.tick - frames.get(y)!.tick);
  let firstDifference = null;
  if (right) for (const key of keys) {
    const diff = difference(left.get(key), right.get(key));
    if (diff) {
      const { epoch, tick } = frames.get(key)!;
      firstDifference = { epoch, tick, ...diff };
      break;
    }
  }
  const items = keys.slice(q.offset, q.offset + q.limit).map(k => right ? {
    before: left.has(k) ? describe(left.get(k)!) : null, after: right.has(k) ? describe(right.get(k)!) : null,
  } : describe(left.get(k)!));
  let htmlPath;
  if (q.html) {
    const sides = [{ metadata: a.metadata, frames: left }];
    if (b && right) sides.push({ metadata: b.metadata, frames: right });
    const bytes = Buffer.from(replayHtml(keys, sides, firstDifference));
    if (bytes.length > maxBytes) throw new Error("回放页过大，请缩小 Tick 范围");
    htmlPath = await publish(root, "replay-" + sha256(bytes) + ".html", bytes);
  }
  return { runId: q.runId, ...(htmlPath && { htmlPath }), metadata: a.metadata, ...(b && { against: q.against, otherMetadata: b.metadata, firstDifference,
    inputDifferences: ["engineBuildHash", "projectHash", "dependencyHash", "scenarioHash", "seed", "map", "swapped", "leftType", "rightType", "x", "y", "distance", "tickLimit", "initialStateHash"]
      .filter(key => a.metadata[key] !== b.metadata[key]) }),
    total: keys.length, offset: q.offset, hasMore: q.offset + items.length < keys.length, items };
}
