import { setTimeout as delay } from "node:timers/promises";
import {
  SimulatorLiveSelectorSchema, SimulatorMutationPayloadSchema, SimulatorScenarioConditionSchema,
  type JsonValue, type SimulatorLiveSelector, type SimulatorStatus,
} from "@rwmod/schema";
import { isSimulatorOperation, type SimulatorSession } from "./simulator-operation.js";
import { liveCondition, resolveActionSection, selectSimulatorUnit, SimulatorScenarioError, type SimulatorScenarioRequest } from "./simulator-scenario.js";

export type LiveSession = Pick<SimulatorSession, "execute"> & { readonly sessionId?: string; readonly registration?: { readonly sessionId: string } };

function requestFor(session: LiveSession, timeoutMs: number, signal?: AbortSignal): SimulatorScenarioRequest {
  return async (op, input) => {
    if (!isSimulatorOperation(op)) throw new Error("未知会话操作");
    return await session.execute(op, input as never, { timeoutMs, ...(signal && { signal }) }) as JsonValue;
  };
}

function fail(code: string, message: string, details: unknown): never {
  throw new SimulatorScenarioError(code, message, JSON.parse(JSON.stringify(details)));
}

function clock(status: SimulatorStatus) {
  const { tick, epoch, paused, gameTimeMillis, gameSpeed, requestedSpeed, renderedTick, stepRemaining } = status;
  return { tick, epoch, paused, gameTimeMillis, gameSpeed, requestedSpeed, renderedTick, stepRemaining };
}

function check(status: SimulatorStatus, epoch: number) {
  if (status.epoch !== epoch) fail("session_epoch_changed", "会话已重建，请重新定位对象", { expectedEpoch: epoch, ...clock(status) });
  if (!status.running || status.failed) fail("session_stopped", status.errorMessage ?? "会话已停止", clock(status));
}

function interrupted(error: unknown, details: unknown): never {
  if (error instanceof Error) {
    const code = "code" in error ? error.code : undefined;
    if (code === "unit_not_found" || code === "query_target_not_found") fail("unit_not_found", error.message, details);
    if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || error.message === "simulator_connection_closed")
      fail("session_disconnected", "会话连接中断，请确认窗口和会话状态", details);
  }
  throw error;
}

export interface LiveStep {
  count?: number | undefined;
  expectedTick?: number | undefined;
  targetTick?: number | undefined;
  epoch?: number | undefined;
  rendered?: boolean | undefined;
  timeoutMs: number;
  waitTimeoutMs: number;
  signal?: AbortSignal | undefined;
}

function waiter(session: LiveSession, options: LiveStep) {
  const deadline = performance.now() + options.waitTimeoutMs;
  const id = session.registration?.sessionId ?? session.sessionId;
  let last: Record<string, unknown> = { sessionId: id, targetTick: options.targetTick, epoch: options.epoch };
  const remember = (data: object) => { last = { ...last, ...data }; };
  const timeout = (): never => fail("step_wait_timeout", "等待超时，已发送的步进不可重发，请核对原会话及目标", last);
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(options.waitTimeoutMs)));
  const io = { timeoutMs: options.timeoutMs, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal };
  const execute: SimulatorSession["execute"] = async (op, payload) => {
    if (performance.now() >= deadline) timeout();
    try {
      const result = await session.execute(op, payload, io);
      if (op === "guarded_control" || op === "status") remember(clock(result as SimulatorStatus));
      if (performance.now() >= deadline) timeout();
      return result;
    } catch (e) {
      if (signal.aborted || performance.now() >= deadline) return timeout();
      if (e instanceof Error && e.message === "simulator_request_timeout") fail("simulator_request_timeout", "单次请求超时，请先核对已发送的指令", last);
      return interrupted(e, last);
    }
  };
  async function advance(status: SimulatorStatus, count?: number) {
    const epoch = options.epoch ?? status.epoch;
    check(status, epoch);
    if (options.rendered && (status.mode !== "gui" || !status.liveGuards))
      fail("render_unsupported", "当前会话不支持等待渲染", last);
    let targetTick = options.targetTick;
    if (count !== undefined) {
      if (!status.liveGuards) fail("step_unsupported", "引擎不支持带状态检查的步进，请升级模拟器", last);
      if (!status.paused || status.stepRemaining !== 0) fail("session_not_idle", "请先暂停并等待已有步进完成", last);
      if (options.expectedTick !== undefined && status.tick !== options.expectedTick) fail("session_changed", "实际起点已变化", last);
      targetTick = status.tick + count;
      remember({ targetTick, acceptedTick: null });
      status = await execute("guarded_control", { action: "step", count, expectedEpoch: epoch, expectedTick: status.tick });
      if (status.targetTick !== targetTick) fail("scenario_invalid_response", "引擎步进回执与目标不一致", last);
      remember({ acceptedTick: status.acceptedTick });
    }
    if (targetTick === undefined) throw new Error("缺少目标 Tick");
    for (;;) {
      check(status, epoch);
      const reached = status.tick >= targetTick;
      const presented = status.renderedTick === undefined ? null : status.renderedTick >= targetTick;
      remember({ reached, presented });
      if (!status.paused || status.tick > targetTick) fail("session_changed", "会话恢复运行或已越过目标", last);
      if (reached && (!options.rendered || presented)) return status;
      if (reached || targetTick - status.tick > 1) await delay(Math.max(1, Math.min(10, deadline - performance.now())));
      status = await execute("status", {});
    }
  }
  return { execute, advance, remember, result: () => last };
}

/** 续等只读状态，不能补发丢失或已受理的步进。 */
export async function waitSimulatorStep(session: LiveSession, options: LiveStep) {
  if ((options.count === undefined) === (options.targetTick === undefined) || (options.count === undefined && options.epoch === undefined))
    throw new Error("步进需指定 count，续等需指定 targetTick 和 epoch");
  const wait = waiter(session, options);
  await wait.advance(await wait.execute("status", {}), options.count);
  return wait.result();
}

export async function untilSimulator(session: LiveSession, condition: unknown, deadlineTick: number, options: Omit<LiveStep, "count" | "targetTick">) {
  const wait = waiter(session, options);
  const request = requestFor(wait, options.timeoutMs);
  const evaluate = liveCondition(SimulatorScenarioConditionSchema.parse(condition), async (op, input) => {
    if ((op === "unit" || op === "query") && input && typeof input === "object" && "unitId" in input) {
      const unit = await wait.execute("unit", { unitId: String(input["unitId"]) });
      if (unit.dead || unit.destroyed || !unit.alive) fail("unit_dead", "等待目标已死亡", { ...wait.result(), unitId: unit.unitId });
      if (op === "unit") return unit;
    }
    return request(op, input);
  });
  let status = await wait.execute("status", {});
  const epoch = options.epoch ?? status.epoch;
  wait.remember({ deadlineTick });
  for (;;) {
    check(status, epoch);
    if (!status.paused || status.stepRemaining) fail("session_not_idle", "请先暂停并等待已有步进完成", wait.result());
    if (status.tick > deadlineTick) fail("scenario_deadline", "已越过条件期限", wait.result());
    const observation = await evaluate();
    const latest = await wait.execute("status", {});
    check(latest, epoch);
    const details = { ...clock(latest), deadlineTick, ...observation };
    if (latest.tick !== status.tick || latest.stateHash !== status.stateHash || !latest.paused || latest.stepRemaining)
      fail("session_changed", "求值期间状态发生改变", details);
    if (observation.matched) return details;
    if (latest.tick >= deadlineTick) fail("scenario_deadline", "到达 Tick 期限，条件未满足", details);
    wait.remember({ lastObservation: details });
    status = await wait.advance(latest, 1);
  }
}

export async function inspectSimulator(session: LiveSession, selector: SimulatorLiveSelector, resources: readonly string[], memory: readonly string[], timeoutMs: number) {
  const request = requestFor(session, timeoutMs);
  const before = await session.execute("status", {}, { timeoutMs });
  if (!before.paused || before.stepRemaining) fail("session_not_idle", "同刻读取前请先暂停，等待已有步进完成", clock(before));
  const unit = await selectSimulatorUnit(request, SimulatorLiveSelectorSchema.parse(selector), "target", before.tick);
  const { unitId } = unit;
  if (!before.liveGuards) fail("inspect_unsupported", "当前会话不支持同刻取样，请升级模拟器", clock(before));
  const snapshot = await session.execute("inspect", { unitId, resources: [...new Set(resources)], memory: [...new Set(memory)] }, { timeoutMs });
  const { runtime } = snapshot;
  if (snapshot.unit.unitId !== unitId || runtime.unitId !== unitId || unit.unitType !== snapshot.unit.unitType || unit.teamId !== snapshot.unit.teamId)
    fail("target_changed", "读取对象已变化", { unitId });
  const after = await session.execute("status", {}, { timeoutMs });
  check(after, before.epoch);
  if (!after.paused || after.stepRemaining || before.stateHash !== after.stateHash || runtime.epoch !== before.epoch ||
      runtime.tick !== before.tick || after.tick !== before.tick)
    fail("session_changed", "采样期间状态改变，请在暂停后重新读取", { before: clock(before), after: clock(after) });
  return { ...clock(after), sampling: "paused", ...snapshot, unsupported: ["customTimer"] };
}

export async function queueSimulatorAction(session: LiveSession, input: {
  selector: SimulatorLiveSelector; actionId?: string | undefined; actionSection?: string | undefined;
  operation: "enqueue" | "cancel"; timeoutMs: number; initial?: SimulatorStatus;
}) {
  const { timeoutMs, actionSection, operation } = input;
  if ((input.actionId === undefined) === (actionSection === undefined)) throw new Error("行动 ID 和节名必须且只能选择一项");
  const selector = SimulatorLiveSelectorSchema.parse(input.selector);
  const request = requestFor(session, timeoutMs);
  const direct = selector.unitId && Object.values(selector).filter(x => x !== undefined).length === 1;
  const before = input.initial ?? (direct && !actionSection ? undefined : await session.execute("status", {}, { timeoutMs }));
  const unitId = direct ? selector.unitId! : (await selectSimulatorUnit(request, selector, "target", before?.tick)).unitId;
  const actionId = actionSection === undefined ? input.actionId : await resolveActionSection(request, unitId, actionSection);
  if (!before) return session.execute("mutate", SimulatorMutationPayloadSchema.parse({ kind: "queueAction", unitId, actionId, operation }), { timeoutMs });
  if (!before.liveGuards) fail("queue_unsupported", "当前会话不支持选择器保护，请升级模拟器", clock(before));
  return session.execute("guarded_mutate", {
    kind: "queueAction", unitId, actionId: actionId!, operation,
    expectedEpoch: before.epoch, ...(before.paused && { expectedTick: before.tick }),
    ...(selector.unitType && { expectedType: selector.unitType }),
    ...(selector.teamId !== undefined && { expectedTeamId: selector.teamId }),
    ...(selector.tags && { expectedTags: selector.tags }),
    ...(selector.hostId && { hostId: selector.hostId, slot: selector.slot! }),
    ...(actionSection && { expectedActionSection: actionSection }),
  }, { timeoutMs });
}
