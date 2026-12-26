import { setTimeout as delay } from "node:timers/promises";
import {
  SimulatorLiveSelectorSchema, SimulatorMutationPayloadSchema, SimulatorScenarioConditionSchema,
  type JsonValue, type SimulatorLiveSelector, type SimulatorStatus,
} from "@rwmod/schema";
import { isSimulatorOperation, type SimulatorSession } from "./simulator-operation.js";
import { liveCondition, resolveActionSection, selectSimulatorUnit, SimulatorScenarioError, type SimulatorScenarioRequest } from "./simulator-scenario.js";

type LiveSession = Pick<SimulatorSession, "execute">;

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
    if (code === "unit_not_found") fail("unit_not_found", error.message, details);
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || error.message === "simulator_connection_closed")
      fail("session_disconnected", "会话连接中断，请确认窗口和会话状态", details);
  }
  throw error;
}

export interface LiveStep {
  count?: number | undefined;
  targetTick?: number | undefined;
  epoch?: number | undefined;
  rendered?: boolean | undefined;
  timeoutMs: number;
  waitTimeoutMs: number;
  signal?: AbortSignal | undefined;
}

/** 续等只读状态，不能补发丢失或已受理的步进。 */
export async function waitSimulatorStep(session: LiveSession, options: LiveStep, initial?: SimulatorStatus) {
  const { count, rendered, waitTimeoutMs, timeoutMs, signal } = options;
  const io = { timeoutMs, ...(signal && { signal }) };
  if ((count === undefined) === (options.targetTick === undefined) || (count === undefined && options.epoch === undefined))
    throw new Error("步进需指定 count，续等需指定 targetTick 和 epoch");
  let status = initial ?? await session.execute("status", {}, io);
  const epoch = options.epoch ?? status.epoch;
  check(status, epoch);
  if (rendered && (status.mode !== "gui" || status.stepRemaining === undefined))
    fail("render_unsupported", "当前会话不支持等待渲染", clock(status));
  if (count !== undefined) {
    if (!status.paused) fail("session_not_paused", "请先暂停再步进", clock(status));
    status = await session.execute("control", { action: "step", count }, io);
    check(status, epoch);
  }
  const targetTick = options.targetTick ?? status.targetTick;
  if (targetTick === undefined) fail("step_unsupported", "引擎没有报告目标 Tick，勿重复步进", clock(status));
  const acceptedTick = count === undefined ? undefined : status.acceptedTick;
  const deadline = performance.now() + waitTimeoutMs;
  for (;;) {
    const reached = status.tick >= targetTick;
    const presented = status.renderedTick === undefined ? null : status.renderedTick >= targetTick;
    const result = { ...clock(status), acceptedTick, targetTick, reached, presented };
    if (reached && (!rendered || presented)) return result;
    if (performance.now() >= deadline) fail("step_wait_timeout", "等待超时，请用 targetTick 和 epoch 续等", result);
    if (!status.paused) fail("session_resumed", "等待期间会话恢复运行", result);
    await delay(Math.min(10, Math.max(1, deadline - performance.now())), undefined, { signal });
    status = await session.execute("status", {}, io).catch(error => {
      if (error instanceof Error && error.message === "simulator_request_timeout")
        fail("step_wait_timeout", "状态请求超时，请按原目标续等", result);
      interrupted(error, result);
    });
    check(status, epoch);
  }
}

export async function untilSimulator(session: LiveSession, condition: unknown, deadlineTick: number, options: Omit<LiveStep, "count" | "targetTick">) {
  const { timeoutMs, waitTimeoutMs, signal } = options;
  const io = { timeoutMs, ...(signal && { signal }) };
  const evaluate = liveCondition(SimulatorScenarioConditionSchema.parse(condition), requestFor(session, timeoutMs, signal));
  let status = await session.execute("status", {}, io);
  const epoch = options.epoch ?? status.epoch;
  const end = performance.now() + waitTimeoutMs;
  for (;;) {
    check(status, epoch);
    if (!status.paused || status.stepRemaining) fail("session_not_idle", "请先暂停并等待已有步进完成", clock(status));
    if (status.tick > deadlineTick) fail("scenario_deadline", "已越过条件期限", clock(status));
    const observation = await evaluate().catch(error => interrupted(error, clock(status)));
    const latest = await session.execute("status", {}, io);
    check(latest, epoch);
    const details = { ...clock(latest), deadlineTick, ...observation };
    if (latest.tick !== status.tick || latest.stateHash !== status.stateHash || !latest.paused || latest.stepRemaining)
      fail("session_changed", "求值期间状态发生改变", details);
    if (observation.matched) return details;
    if (latest.tick >= deadlineTick) fail("scenario_deadline", "到达 Tick 期限，条件未满足", details);
    const remaining = end - performance.now();
    if (remaining <= 0) fail("step_wait_timeout", "条件等待超时", details);
    try {
      await waitSimulatorStep(session, { ...options, count: 1, epoch, waitTimeoutMs: remaining }, latest);
    } catch (error) {
      if (error instanceof SimulatorScenarioError && error.code === "step_wait_timeout")
        fail(error.code, error.message, { ...error.details as object, lastObservation: details });
      throw error;
    }
    status = await session.execute("status", {}, io);
    check(status, epoch);
    if (status.tick !== latest.tick + 1) fail("session_changed", "出现额外步进，无法确认首次命中", clock(status));
  }
}

export async function inspectSimulator(session: LiveSession, selector: SimulatorLiveSelector, resources: readonly string[], memory: readonly string[], timeoutMs: number) {
  const request = requestFor(session, timeoutMs);
  const before = await session.execute("status", {}, { timeoutMs });
  if (!before.paused || before.stepRemaining) fail("session_not_idle", "同刻读取前请先暂停，等待已有步进完成", clock(before));
  const unit = await selectSimulatorUnit(request, SimulatorLiveSelectorSchema.parse(selector), "target", before.tick);
  const { unitId } = unit;
  const runtime = await session.execute("unit_runtime", { unitId }, { timeoutMs });
  const fields = [];
  for (const name of new Set(resources)) fields.push(await request("mutate", { kind: "resource", unitId, resourceName: name, operation: "read" }));
  for (const name of new Set(memory)) fields.push(await request("mutate", { kind: "memory", unitId, memoryName: name, operation: "read" }));
  const after = await session.execute("status", {}, { timeoutMs });
  check(after, before.epoch);
  if (!after.paused || after.stepRemaining || before.stateHash !== after.stateHash || runtime.epoch !== before.epoch ||
      runtime.tick !== before.tick || after.tick !== before.tick)
    fail("session_changed", "采样期间状态改变，请在暂停后重新读取", { before: clock(before), after: clock(after) });
  return { ...clock(after), sampling: "paused", unit, runtime, fields, unsupported: ["customTimer"] };
}

export async function queueSimulatorAction(session: LiveSession, input: {
  selector: SimulatorLiveSelector; actionId?: string | undefined; actionSection?: string | undefined;
  operation: "enqueue" | "cancel"; timeoutMs: number;
}) {
  const { timeoutMs, actionSection, operation } = input;
  if ((input.actionId === undefined) === (actionSection === undefined)) throw new Error("行动 ID 和节名必须且只能选择一项");
  const selector = SimulatorLiveSelectorSchema.parse(input.selector);
  const request = requestFor(session, timeoutMs);
  const direct = selector.unitId && Object.values(selector).filter(x => x !== undefined).length === 1;
  const before = direct && !actionSection ? undefined : await session.execute("status", {}, { timeoutMs });
  const unitId = direct ? selector.unitId! : (await selectSimulatorUnit(request, selector, "target", before?.tick)).unitId;
  const actionId = actionSection === undefined ? input.actionId : await resolveActionSection(request, unitId, actionSection);
  if (before) {
    const current = await session.execute("status", {}, { timeoutMs });
    check(current, before.epoch);
    if (selector.hostId && (await selectSimulatorUnit(request, selector)).unitId !== unitId)
      fail("scenario_slot_mismatch", "挂点已被替换，请重新选择", { unitId });
  }
  return session.execute("mutate", SimulatorMutationPayloadSchema.parse({ kind: "queueAction", unitId, actionId, operation }), { timeoutMs });
}
