import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { mapWithConcurrency } from "./simulator-runs.js";
import {
  queueSimulatorAction, resolveWritableInsideRoot, SimulatorRemoteError, SimulatorScenarioError,
  untilSimulator, waitSimulatorStep, type SimulatorSession,
} from "@rwmod/core";
import { sha256 } from "@rwmod/schema";
import { CliUsageError, integerOption, option, type ParsedArguments } from "./args.js";
import { readJson, writeArtifact, writeCanonicalJson } from "./io.js";

const screenshots = ".rwmod/simulator/screenshots";
const captureIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;

export function captureManifest(name: string) {
  return captureIdPattern.test(name) ? screenshots + "/" + name + "/manifest.json" : undefined;
}

export async function listCaptures(root: string, args: ParsedArguments) {
  const limit = integerOption(args, "limit", 10, { min: 1, max: 50 });
  const offset = integerOption(args, "offset", 0, { min: 0, max: 2147483647 });
  const dir = await resolveWritableInsideRoot(root, screenshots);
  const dirs = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return [];
  });
  const ids = dirs.filter(d => d.isDirectory() && captureIdPattern.test(d.name)).map(d => d.name);
  const files = await mapWithConcurrency(ids, 8, async captureId => {
    const manifest = captureManifest(captureId)!;
    const info = await lstat(join(root, manifest)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    return { captureId, manifest, updated: info?.mtimeMs ?? 0 };
  });
  const page = [...files].sort((a,b) => b.updated - a.updated || a.captureId.localeCompare(b.captureId)).slice(offset, offset + limit);
  const items = await mapWithConcurrency(page, 8, async ({ captureId, manifest, updated }) => {
    const base = { captureId, manifest, updatedAt: updated ? new Date(updated).toISOString() : null };
    try {
      const path = await resolveWritableInsideRoot(root, manifest);
      const info = await lstat(path);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("清单必须是限额内的普通文件");
      const m = await readJson(path) as { source: string; frames: unknown[]; complete: boolean; triggerTick: number;
        trigger: { kind: string }; map: string; seed: number; offsets: number[] };
      if (m?.source !== "engine" || !Array.isArray(m.frames) || !Array.isArray(m.offsets) || m.offsets.length > 32 ||
          !m.offsets.every(Number.isSafeInteger) || typeof m.trigger?.kind !== "string" || !Number.isInteger(m.triggerTick) ||
          typeof m.map !== "string" || !Number.isInteger(m.seed) || typeof m.complete !== "boolean") throw new Error("采集清单无效");
      return { ...base, complete: m.complete && m.frames.length === m.offsets.length && m.frames.length > 0,
        trigger: m.trigger.kind, triggerTick: m.triggerTick, map: m.map, seed: m.seed, offsets: m.offsets, frameCount: m.frames.length };
    } catch (error) {
      return { ...base, complete: false, issue: error instanceof Error ? error.message : String(error) };
    }
  });
  return { total: files.length, offset, count: items.length, hasMore: offset + items.length < files.length, items };
}

export async function captureSimulator(root: string, original: SimulatorSession, args: ParsedArguments) {
  const raw = option(args, "offsets") ?? "0,1,5,15";
  if (!/^\d+(,\d+)*$/u.test(raw)) throw new CliUsageError("仅支持非负相对 Tick，负偏移需要预采集");
  const offsets = raw.split(",").map(Number);
  if (offsets.length > 32 || offsets.some((n, i) => n > 1000000 || i > 0 && n <= offsets[i-1]!))
    throw new CliUsageError("相对 Tick 必须递增，最多 32 帧，各项不超过 1000000");
  const unitId = option(args, "unit-id");
  if (unitId !== undefined && !/^\d+$/u.test(unitId)) throw new CliUsageError("单位 ID 无效");
  const projectile = option(args, "projectile"), effect = option(args, "effect");
  const file = option(args, "condition"), actionSection = option(args, "action-section");
  const triggers = [projectile, effect, file, actionSection].filter(v => v !== undefined);
  if (triggers.length > 1 || triggers.some(v => !v?.trim()) || (actionSection && !unitId))
    throw new CliUsageError("最多指定一种触发条件，按节排队需要 --unit-id");
  const timeoutMs = integerOption(args, "timeout-ms", 8000, { min: 100, max: 60000 });
  const waitTimeoutMs = integerOption(args, "wait-timeout-ms", 30000, { min: 1, max: 3600000 });
  const end = performance.now() + waitTimeoutMs;
  const budget = AbortSignal.timeout(waitTimeoutMs);
  const expired = () => new SimulatorScenarioError("capture_timeout", "关键帧等待超时", { sessionId: original.registration.sessionId });
  let actionSent = false;
  const session: SimulatorSession = {
    registration: original.registration,
    async execute(op, input, options) {
      if (performance.now() >= end) throw expired();
      const signal = options?.signal ? AbortSignal.any([budget, options.signal]) : budget;
      try {
        const result = await original.execute(op, input, { ...options, signal,
          ...(op === "guarded_mutate" && { onSent: () => { actionSent = true; } }) });
        if (performance.now() >= end && op !== "guarded_mutate") throw expired();
        return result;
      } catch (error) {
        if (budget.aborted && op !== "guarded_mutate") throw expired();
        throw error;
      }
    },
  };
  const initial = await session.execute("status", {}, { timeoutMs });
  if (!initial.liveGuards || initial.mode !== "gui" || !initial.paused || initial.stepRemaining !== 0)
    throw new CliUsageError("需要已暂停且无待执行步进的新版 GUI 会话");
  const { epoch } = initial;
  const deadlineTick = integerOption(args, "deadline-tick", initial.tick + 120, { min: initial.tick, max: 2147483647 });
  let tick = initial.tick;
  async function move(targetTick: number) {
    const budget = end - performance.now();
    if (budget <= 0) throw new SimulatorScenarioError("capture_timeout", "关键帧等待超时", { tick, targetTick, epoch });
    const result = await waitSimulatorStep(session, { epoch, timeoutMs, waitTimeoutMs: budget, rendered: true, expectedTick: tick,
      ...(targetTick === tick ? { targetTick } : { count: targetTick - tick }) });
    if (result["tick"] !== targetTick) throw new SimulatorScenarioError("capture_missed", "未呈现目标 Tick", { targetTick, epoch });
    tick = targetTick;
  }
  const { sessionId, projectHash, engineBuildHash } = session.registration;
  const { map, seed } = initial;
  const captureId = randomUUID();
  const directory = await resolveWritableInsideRoot(root, screenshots + "/" + captureId);
  let lastPosition: { x: number; y: number } | undefined;
  async function samplePosition(id: string) {
    try {
      const unit = await session.execute("unit", { unitId: id }, { timeoutMs });
      lastPosition = { x: unit.x, y: unit.y };
      return !unit.alive;
    } catch (error) {
      if (error instanceof SimulatorRemoteError && error.code === "unit_not_found") return true;
      throw error;
    }
  }
  // 发射单位被移除后，弹体仍可按来源 ID 查询。
  if (unitId && await samplePosition(unitId) && actionSection)
    throw new SimulatorScenarioError("unit_not_found", "行动单位已移除或死亡", { unitId });
  let trigger: unknown = { kind: "current" };
  if (file) {
    const condition = await readJson(file);
    const observation = await untilSimulator(session, condition, deadlineTick, { epoch, timeoutMs, waitTimeoutMs });
    trigger = { kind: "condition", condition, observation };
    tick = observation.tick;
  } else if (actionSection) {
    const receipt = await queueSimulatorAction(session, { selector: { unitId }, actionSection, operation: "enqueue", timeoutMs, initial })
      .catch(error => {
        if (!actionSent || error instanceof SimulatorRemoteError) throw error;
        throw new SimulatorScenarioError("capture_action_unconfirmed", "请核对队列，勿重复提交", { sessionId, unitId: unitId!, actionSection });
      });
    if (receipt.kind !== "queueAction") throw new Error("引擎返回错误的行动回执");
    if (!receipt.accepted)
      throw new SimulatorScenarioError("capture_action_rejected", "触发行动未入队", { receipt });
    trigger = { kind: "enqueue", actionSection, receipt };
  } else if (projectile || effect) {
    const kind = projectile ? "projectiles" : "effects";
    for (;;) {
      const page = await session.execute(kind, { cursor: 0, limit: 1, active: true,
        ...(unitId && (projectile ? { sourceUnitId: unitId } : { attachedUnitId: unitId })), name: (projectile ?? effect)! }, { timeoutMs });
      if (page.epoch !== epoch || page.tick !== tick) throw new Error("观测时会话或 Tick 已改变");
      if (page.items.length) {
        if (page.total !== 1) throw new SimulatorScenarioError("capture_ambiguous", projectile ? "弹体不唯一，请限定发射单位" : "特效不唯一，请限定附着单位", { total: page.total, tick });
        trigger = { kind, item: page.items[0] };
        break;
      }
      if (tick >= deadlineTick) throw new SimulatorScenarioError("capture_missed", "期限内没有观测到触发对象，短特效可能已错过", { tick, epoch, deadlineTick });
      await move(tick + 1);
    }
  }
  const triggerTick = tick;
  const frames = [];
  const seen = new Set<string>();
  const rows: string[] = [];
  const manifest = join(directory, "manifest.json");
  const metadata = { source: "engine", sessionId, projectHash, engineBuildHash, epoch, map, seed, unitId, trigger, triggerTick, offsets };
  try {
    await writeCanonicalJson(manifest, { ...metadata, frames: [], complete: false });
    for (const [index, offset] of offsets.entries()) {
      const targetTick = triggerTick + offset;
      await move(targetTick);
      const missing = unitId ? await samplePosition(unitId) : false;
      const shot = await session.execute("gui", { action: "screenshot" }, { timeoutMs });
      const state = await session.execute("status", {}, { timeoutMs });
      if (shot.action !== "screenshot" || !shot.frame?.camera || shot.frame.tick !== targetTick ||
          !shot.frame.paused || state.epoch !== epoch || state.tick !== targetTick || !state.paused)
        throw new SimulatorScenarioError("capture_missed", "未取得匹配的实际渲染帧", { targetTick, tick: state.tick, epoch: state.epoch });
      const bytes = Buffer.from(shot.png, "base64"), hash = sha256(bytes);
      const path = targetTick + ".png";
      await writeArtifact(join(directory, path), bytes);
      frames.push({ path, targetTick, ...shot.frame, width: shot.width, height: shot.height, hash,
        repeated: seen.has(hash), ...(unitId && { missing, lastPosition }) });
      seen.add(hash);
      const x = (index % 3) * 400, y = Math.floor(index / 3) * 260;
      rows.push(`<image x="${x}" y="${y}" width="400" height="230" href="data:image/png;base64,${shot.png}"/><text x="${x+8}" y="${y+248}" fill="white">Tick ${targetTick}</text>`);
      await writeCanonicalJson(manifest, { ...metadata, frames, complete: false });
    }
    const sheet = join(directory, "sheet.svg");
    await writeArtifact(sheet, `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.min(3, frames.length)*400}" height="${Math.ceil(frames.length/3)*260}"><rect width="100%" height="100%" fill="#15202b"/>${rows.join("")}</svg>`);
    await writeCanonicalJson(manifest, { ...metadata, frames, sheet: "sheet.svg", complete: true });
    return { ...metadata, captureId, manifest, sheet, frames };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    const code = error instanceof SimulatorScenarioError ? error.code : "capture_failed";
    throw new SimulatorScenarioError(code, cause + (actionSection ? "，行动已受理，勿重复排队" : ""),
      JSON.parse(JSON.stringify({ sessionId, trigger, triggerTick, manifest, completedFrames: frames.length,
        ...(error instanceof SimulatorScenarioError && { cause: error.details }) })));
  }
}
