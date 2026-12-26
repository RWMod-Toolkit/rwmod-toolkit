import { expandScenarioFragments } from "./simulator-fragments.js";
import { SimulatorRemoteError, simulatorTransportMetrics } from "./simulator-client.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { link, mkdir, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import {
  SimulatorCommandResultSchema,
  SimulatorEngineCommandSchema,
  SimulatorEventPageSchema,
  SimulatorLogicStatusSchema,
  SimulatorTraceEventPageSchema,
  SimulatorEffectsResultSchema,
  SimulatorMutationPayloadSchema,
  SimulatorMutationResultSchema,
  SimulatorNativeChecksumSchema,
  SimulatorProjectilesResultSchema,
  SimulatorQueryResultSchema,
  SimulatorScenarioSchema,
  SimulatorSessionRegistrationSchema,
  SimulatorSpawnPayloadSchema,
  SimulatorStateDeltaPayloadSchema,
  SimulatorStateHashesSchema,
  SimulatorUnitDetailsSchema,
  SimulatorUnitActionsResultSchema,
  SimulatorUnitsResultSchema,
  SimulatorUnitRuntimeResultSchema,
  SimulatorUnsafePayloadSchema,
  SimulatorUnsafeResultSchema,
  canonicalJson,
  sha256,
  type JsonValue,
  type SimulatorEngineCommand,
  type SimulatorEvent,
  type SimulatorNativeChecksum,
  type SimulatorScenario,
  type SimulatorLiveSelector,
  type SimulatorScenarioRunDependency,
  type SimulatorScenarioCommand,
  type SimulatorScenarioCondition,
  type SimulatorScenarioMutation,
  type SimulatorScenarioNumber,
  type SimulatorScenarioOperand,
  type SimulatorScenarioStep,
  type SimulatorScenarioUnitId,
  type SimulatorScenarioVariable,
  type SimulatorSessionRegistration,
  type SimulatorStateChange,
  type SimulatorStateHashes,
} from "@rwmod/schema";
import {
  executeUnsafeSimulatorRequest,
  isSimulatorOperation,
  openSimulatorSession,
} from "./simulator-operation.js";

export type SimulatorScenarioRequest = (type: string, payload: JsonValue, timeoutMs?: number) => Promise<JsonValue>;

function scenarioMetrics() {
  return {
    ...simulatorTransportMetrics(), eventLoopWaitMs: 0, pages: 0, emptyPages: 0, jsonBytes: 0,
    elapsedMs: 0, drainMs: 0, lastTick: null as number | null, lastCursor: 0,
  };
}

export interface SimulatorScenarioExecutionResult {
  readonly scenarioName: string;
  readonly scenarioHash: string;
  readonly startTick: number;
  readonly endTick: number;
  readonly stateHash: string;
  readonly unsafeDev: boolean;
  readonly tainted: boolean;
  readonly consistencyProofAvailable: boolean;
  readonly stepsExecuted: number;
  readonly commandsScheduled: number;
  readonly eventCount: number;
  readonly intervention?: "observation" | "directed" | "debugTrigger";
  readonly expectedRejectionCount?: number;
  readonly eventMetrics?: ReturnType<typeof scenarioMetrics>;
  readonly stateTimeline: readonly SimulatorStateCheckpoint[];
  readonly variables: Readonly<Record<string, JsonValue>>;
  readonly aliases: Readonly<Record<string, string>>;
  /** 查询/变更 bind 的原始值，供运行记录离线复核。 */
  readonly bindings?: Readonly<Record<string, JsonValue>>;
  readonly assertions?: readonly SimulatorScenarioAssertionAudit[];
}

export interface SimulatorScenarioAssertionEvaluation {
  readonly boundValue?: { readonly name: string; readonly path: string };
  readonly leftActual: JsonValue;
  readonly operator: "eq" | "ne" | "lt" | "lte" | "gt" | "gte";
  readonly rightExpected: JsonValue;
  readonly tolerance?: number;
  readonly passed: boolean;
}

export interface SimulatorScenarioAssertionAudit {
  readonly assertionId: string;
  readonly rejection?: JsonValue;
  readonly description: string;
  readonly tick: number;
  readonly passed: boolean;
  readonly evaluations: readonly SimulatorScenarioAssertionEvaluation[];
  readonly unitIds: readonly string[];
  readonly eventTypes: readonly string[];
  readonly bindings: readonly string[];
}

export interface SimulatorStateCheckpoint {
  readonly epoch: number;
  readonly tick: number;
  readonly stateHash: string;
  readonly hashes: SimulatorStateHashes;
  readonly nativeChecksum: SimulatorNativeChecksum;
  readonly changes: readonly SimulatorStateChange[];
}

export interface SimulatorScenarioRunResult extends SimulatorScenarioExecutionResult {
  readonly sessionId: string;
  readonly projectId: string;
  readonly map: string;
  readonly seed: number;
  readonly protocolVersion: string;
  readonly engineBuildHash: string;
  readonly gameVersion: string;
  readonly projectHash?: string;
  readonly dependencyHash?: string;
  readonly initialStateHash?: string;
  readonly opening?: SimulatorSessionRegistration["opening"];
  readonly engineVersion?: string;
  readonly engineSource?: "classpath" | "jpackage";
  readonly noNukes?: boolean;
  readonly aiDifficulty?: number;
  readonly requestedMap?: string;
  readonly requestedSeed?: number;
}

export interface SimulatorConsistencyProofStatus {
  readonly unsafeDev: boolean;
  readonly tainted: boolean;
  readonly consistencyProofAvailable: boolean;
}

export interface SimulatorScenarioFieldDifference {
  readonly path: string;
  readonly baseline: SimulatorStateChange | null;
  readonly candidate: SimulatorStateChange | null;
}

export interface SimulatorScenarioComparison {
  readonly consistent: boolean;
  readonly checkpointsCompared: number;
  readonly firstDifference: {
    readonly reason: "checkpoint_missing" | "position_mismatch" | "state_mismatch";
    readonly checkpointIndex: number;
    readonly subsystem: keyof SimulatorStateHashes | null;
    readonly baseline: Omit<SimulatorStateCheckpoint, "changes"> | null;
    readonly candidate: Omit<SimulatorStateCheckpoint, "changes"> | null;
    readonly fields: readonly SimulatorScenarioFieldDifference[];
  } | null;
}

export class SimulatorScenarioError extends Error {
  readonly code: string;
  readonly details: JsonValue | undefined;

  constructor(code: string, message: string, details?: JsonValue) {
    super(message);
    this.name = "SimulatorScenarioError";
    this.code = code;
    this.details = details;
  }
}

function scenarioError(code: string, message: string, details?: JsonValue): never {
  throw new SimulatorScenarioError(code, message, details);
}

function jsonObject(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return scenarioError("scenario_invalid_response", `${name} 必须是 JSON 对象`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function jsonPayload(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function parseSimulatorConsistencyProofStatus(value: unknown): SimulatorConsistencyProofStatus {
  const object = jsonObject(value, "status");
  const unsafeDev = object["unsafeDev"];
  const tainted = object["tainted"];
  const consistencyProofAvailable = object["consistencyProofAvailable"];
  if (typeof unsafeDev !== "boolean"
    || typeof tainted !== "boolean"
    || typeof consistencyProofAvailable !== "boolean") {
    return scenarioError("scenario_invalid_response", "status 缺少 unsafeDev/tainted/consistencyProofAvailable");
  }
  if ((tainted && !unsafeDev) || consistencyProofAvailable === tainted) {
    return scenarioError("scenario_invalid_response", "status 的 unsafe taint 状态不一致");
  }
  return { unsafeDev, tainted, consistencyProofAvailable };
}

function statusFrom(value: unknown): SimulatorStateCheckpoint {
  const object = jsonObject(value, "status");
  parseSimulatorConsistencyProofStatus(value);
  const epoch = object["epoch"];
  const tick = object["tick"];
  const stateHash = object["stateHash"];
  if (!Number.isInteger(epoch) || typeof epoch !== "number" || epoch < 0 || epoch > 2_147_483_647) {
    return scenarioError("scenario_invalid_response", "status.epoch 必须是非负整数");
  }
  if (!Number.isInteger(tick) || typeof tick !== "number" || tick < 0 || tick > 2_147_483_647) {
    return scenarioError("scenario_invalid_response", "status.tick 必须是非负整数");
  }
  if (typeof stateHash !== "string" || !/^[a-f0-9]{64}$/u.test(stateHash)) {
    return scenarioError("scenario_invalid_response", "status.stateHash 必须是 SHA-256");
  }
  const hashes = SimulatorStateHashesSchema.parse(object["stateHashes"]);
  const nativeChecksum = SimulatorNativeChecksumSchema.parse(object["nativeChecksum"]);
  if (hashes.overall !== stateHash) {
    return scenarioError("scenario_invalid_response", "status.stateHash 与 stateHashes.overall 不一致");
  }
  return { epoch, tick, stateHash, hashes, nativeChecksum, changes: [] };
}

function readJsonPointer(root: JsonValue, pointer: string): JsonValue {
  let current = root;
  if (pointer.length === 0) return current;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/u.test(key)) {
        return scenarioError("scenario_path_missing", `数组索引无效：${pointer}`);
      }
      const index = Number(key);
      const next = current[index];
      if (next === undefined) return scenarioError("scenario_path_missing", `路径不存在：${pointer}`);
      current = next;
      continue;
    }
    if (typeof current !== "object" || current === null || !(key in current)) {
      return scenarioError("scenario_path_missing", `路径不存在：${pointer}`);
    }
    current = current[key] as JsonValue;
  }
  return current;
}

function variableAccepts(variable: SimulatorScenarioVariable, value: JsonValue): boolean {
  switch (variable.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "json":
      return true;
  }
}

function integer(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    return scenarioError("scenario_invalid_value", `${name} 必须是 ${min} 到 ${max} 的整数`);
  }
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

type Flow = "normal" | "break";

export async function selectSimulatorUnit(request: SimulatorScenarioRequest, selector: SimulatorLiveSelector, alias = "target", tick: number | null = null) {
  const { unitType, teamId, tags, hostId, slot, unitId } = selector;
  let childId: string | undefined;
  if (hostId !== undefined && slot !== undefined) {
    const runtime = SimulatorUnitRuntimeResultSchema.parse(await request("unit_runtime", { unitId: hostId }));
    const matches = runtime.attachmentSlots.filter(item => item.name === slot);
    if (!matches.length) scenarioError("scenario_slot_missing", "宿主没有挂点 " + slot);
    if (matches.length !== 1) scenarioError("scenario_slot_ambiguous", "宿主挂点重名 " + slot);
    childId = matches[0]!.unitId ?? undefined;
    if (!childId) scenarioError("scenario_slot_empty", "挂点当前没有附属单位 " + slot);
  }
  const units = SimulatorUnitsResultSchema.parse(await request("units", {
    ...((childId ?? unitId) ? { unitIds: [childId ?? unitId!] } : {}),
    ...(unitType === undefined ? {} : { types: [unitType] }),
    ...(teamId === undefined ? {} : { teamIds: [teamId] }),
    ...(tags === undefined ? {} : { tags }),
    alive: true, limit: 100,
  }));
  if (units.total !== 1 || units.unitDetails.length !== 1) scenarioError(units.total ? "scenario_unit_ambiguous" : "scenario_unit_missing", `选择器 ${alias} 命中 ${units.total} 个单位`, jsonPayload({ ...units, selector, alias, tick, reason: units.total ? "multiple" : "unknown" }));
  const unit = units.unitDetails[0]!;
  if ((unitId && unit.unitId !== unitId) || (childId && unit.unitId !== childId)) scenarioError("scenario_slot_mismatch", "单位查询结果与挂点不符");
  return unit;
}

export async function resolveActionSection(request: SimulatorScenarioRequest, unitId: string, section: string): Promise<string> {
  const actions = [];
  for (;;) {
    const page = SimulatorUnitActionsResultSchema.parse(await request("unit_actions", { unitId, offset: actions.length, limit: 1000 }));
    if (actions.length && page.offset !== actions.length) scenarioError("scenario_invalid_response", "行动分页游标不一致");
    actions.push(...page.actions);
    if (!page.truncated && actions.length >= (page.total ?? 0)) break;
    if (!page.actions.length || actions.length >= 10000) scenarioError("scenario_invalid_response", "行动列表不完整");
  }
  const matches = actions.filter((action) => action.actionSection === section);
  if (matches.length !== 1) {
    const candidates = matches.length ? matches : actions;
    return scenarioError(matches.length ? "scenario_action_ambiguous" : "scenario_action_not_visible",
      matches.length ? `单位 ${unitId} 行动节 ${section} 命中 ${matches.length} 项` : `单位 ${unitId} 的当前可见列表中没有行动节 ${section}`,
      jsonPayload({ total: candidates.length, candidates: candidates.slice(0, 30).map(
        ({ actionId, actionSection, title, locked, lockMessage, price, unitType }) =>
          ({ actionId, actionSection, title, locked, lockMessage, price, unitType })) }));
  }
  return matches[0]!.actionId;
}

class ScenarioExecution {
  async observe(condition: SimulatorScenarioCondition) {
    const evaluations: SimulatorScenarioAssertionEvaluation[] = [];
    const matched = await this.condition(condition, evaluations);
    return { matched, evaluations };
  }

  private readonly scenario: SimulatorScenario;
  private tracing = false;
  private traceCursor = 0;
  private readonly logicEvents: SimulatorEvent[] = [];
  private logicTruncated = false;
  private logicEvidence() {
    if (!this.logicEvents.length && !this.logicTruncated) return {};
    const linked = this.events.filter(e=>e.rootCauseId && e.eventType!=="state.delta");
    return {logicEvents:[...this.logicEvents,...linked.slice(0,4096)],logicTruncated:this.logicTruncated||linked.length>4096};
  }
  private async captureLogic(deadline?: number) {
    if (!this.tracing || this.logicEvents.length>=4096) return;
    for(;;) {
      const remaining = deadline === undefined ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) scenarioError("scenario_wait_timeout", "等待追踪事件排空超时");
      const page=SimulatorTraceEventPageSchema.parse(await this.request("trace",{
        kind:"events",cursor:this.traceCursor,limit:Math.min(1000,4096-this.logicEvents.length),phases:["logic"]
      }, remaining));
      this.logicEvents.push(...page.items);
      if (page.hasMore && page.nextCursor<=this.traceCursor) scenarioError("scenario_invalid_response","追踪游标没有前进");
      this.traceCursor=page.nextCursor;
      if(this.logicEvents.length>=4096){this.logicTruncated=true;return}
      if(!page.hasMore)return;
    }
  }
  private readonly request: SimulatorScenarioRequest;
  private guardedSteps = false;
  private readonly waitTimeoutMs: number;
  private readonly variables = new Map<string, JsonValue>();
  private readonly variableDefinitions = new Map<string, SimulatorScenarioVariable>();
  private readonly aliases = new Map<string, string>();
  private readonly bindings = new Map<string, JsonValue>();
  private readonly events: SimulatorEvent[] = [];
  private readonly stateTimeline: SimulatorStateCheckpoint[] = [];
  private readonly assertions: SimulatorScenarioAssertionAudit[] = [];
  private readonly commandsByTick = new Map<number, number>();
  private proofStatus: SimulatorConsistencyProofStatus | undefined;
  private eventCursor = 0;
  private reliableEvents = false;
  private clientSequence = 0;
  private intervention: "observation" | "directed" | "debugTrigger" = "observation";
  private expectedRejectionCount = 0;
  private step: Record<string, JsonValue> = {};
  private readonly unitTypes = new Map<string, string>();
  private stepsExecuted = 0;
  private commandsScheduled = 0;

  constructor(scenario: SimulatorScenario, request: SimulatorScenarioRequest, waitTimeoutMs: number,
    private readonly eventMetrics = scenarioMetrics()) {
    this.scenario = scenario;
    this.request = request;
    this.waitTimeoutMs = waitTimeoutMs;
    for (const [name, unitId] of Object.entries(scenario.aliases)) this.aliases.set(name, unitId);
    for (const [name, definition] of Object.entries(scenario.variables)) {
      this.variableDefinitions.set(name, definition);
      this.variables.set(name, definition.value);
    }
  }

  async run(resumeEvents = false): Promise<SimulatorScenarioExecutionResult> {
    let failure: unknown;
    try {
      const startValue = await this.request("control", { action: "pause" });
      const start = statusFrom(startValue);
      const paused = jsonObject(startValue, "status");
      this.guardedSteps = paused["liveGuards"] === true;
      if (paused["stepRemaining"]) scenarioError("session_not_idle", "请先等待已有步进完成");
      const startProof = parseSimulatorConsistencyProofStatus(startValue);
      this.proofStatus = startProof;
      // 长驻会话已确认的事件可能已回收。先读当前最早可用游标，再登记可靠消费。
      if (resumeEvents) this.eventCursor = SimulatorEventPageSchema.parse(await this.request("events", { limit: 1 })).cursor;
      await this.refreshEvents();
      this.events.length = 0;
      this.stateTimeline.length = 0;
      this.stateTimeline.push(start);
      const flow = await this.executeSteps(this.scenario.steps);
      if (flow === "break") scenarioError("scenario_break_outside_loop", "break 只能出现在循环中");
      await this.refreshEvents();
      if (this.tracing) {
        const status = SimulatorLogicStatusSchema.parse(await this.request("trace", {kind:"logic", action:"stop"}));
        this.logicTruncated ||= status.exhausted;
        this.tracing = false;
      }
      const endValue = await this.request("status", {});
      const end = statusFrom(endValue);
      const endProof = parseSimulatorConsistencyProofStatus(endValue);
      if (startProof.tainted && !endProof.tainted) {
        scenarioError("scenario_invalid_response", "status.tainted 在场景执行期间回退");
      }
      const finalCheckpoint = this.stateTimeline.at(-1);
      if (finalCheckpoint?.stateHash !== end.stateHash
        || finalCheckpoint.epoch !== end.epoch
        || finalCheckpoint.tick !== end.tick) {
        scenarioError("scenario_invalid_response", "状态增量时间线与最终 status 不一致");
      }
      return {
        scenarioName: this.scenario.name,
        scenarioHash: sha256(canonicalJson(JSON.parse(JSON.stringify(this.scenario)) as JsonValue)),
        startTick: start.tick,
        endTick: end.tick,
        stateHash: end.stateHash,
        ...endProof,
        stepsExecuted: this.stepsExecuted,
        commandsScheduled: this.commandsScheduled,
        eventCount: this.events.length,
        intervention: this.intervention,
        expectedRejectionCount: this.expectedRejectionCount,
        eventMetrics: this.eventMetrics,
        ...this.logicEvidence(),
        stateTimeline: this.stateTimeline,
        variables: Object.fromEntries([...this.variables].sort(([left], [right]) => left.localeCompare(right, "en"))),
        aliases: Object.fromEntries([...this.aliases].sort(([left], [right]) => left.localeCompare(right, "en"))),
        bindings: Object.fromEntries([...this.bindings].sort(([left], [right]) => left.localeCompare(right, "en"))),
        assertions: this.assertions,
      };
    } catch (error) {
      failure = error;
      throw this.failureError(error);
    } finally {
      let stopError: unknown;
      if (this.tracing) {
        try { await this.request("trace", {kind:"logic",action:"stop"}); }
        catch (error) { stopError = error; }
      }
      if (this.reliableEvents) {
        try {
          await this.request("events", {
            cursor: this.eventCursor,
            limit: 1,
            clientId: this.scenario.clientId,
            ackCursor: this.eventCursor,
            reliable: false,
          });
        } catch (error) {
          if (failure === undefined) throw this.failureError(error);
        }
      }
      if (stopError && failure === undefined) throw this.failureError(stopError);
    }
  }

  private failureError(error: unknown): SimulatorScenarioError {
    const evidence = this.partialEvidence();
    const context = { ...this.step, tick: this.stateTimeline.at(-1)?.tick ?? null };
    if (error instanceof SimulatorScenarioError) {
      const causeDetails = error.details;
      return new SimulatorScenarioError(error.code, error.message, {
        ...context,
        ...(typeof causeDetails === "object" && causeDetails !== null && !Array.isArray(causeDetails)
          ? causeDetails : { causeDetails: causeDetails ?? null }),
        evidence,
        assertions: this.assertions,
      } as unknown as JsonValue);
    }
    return new SimulatorScenarioError(
      "scenario_run_failed",
      error instanceof Error ? error.message : String(error),
      { ...context, evidence, ...(error instanceof Error && "sent" in error && "details" in error
        ? jsonObject(error.details, "details") as Record<string, JsonValue> : {}),
        ...(error instanceof SimulatorRemoteError
        ? { remoteCode: error.code, remoteDetails: error.details ?? null }
        : { causeCode: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "scenario_request_failed" }) },
    );
  }

  private async status(timeoutMs?: number): Promise<SimulatorStateCheckpoint> {
    const value = await this.request("status", {}, timeoutMs);
    this.proofStatus = parseSimulatorConsistencyProofStatus(value);
    return statusFrom(value);
  }

  /** 失败时尽量保留已执行部分；字段使用 null 表示尚未拿到对应状态。 */
  private partialEvidence(): JsonValue {
    const first = this.stateTimeline[0];
    const last = this.stateTimeline.at(-1);
    return jsonPayload({
      scenarioName: this.scenario.name,
      scenarioHash: sha256(canonicalJson(JSON.parse(JSON.stringify(this.scenario)) as JsonValue)),
      startTick: first?.tick ?? null,
      endTick: last?.tick ?? null,
      stateHash: last?.stateHash ?? null,
      unsafeDev: this.proofStatus?.unsafeDev ?? null,
      tainted: this.proofStatus?.tainted ?? null,
      consistencyProofAvailable: this.proofStatus?.consistencyProofAvailable ?? null,
      stepsExecuted: this.stepsExecuted,
      commandsScheduled: this.commandsScheduled,
      eventCount: this.events.length,
      intervention: this.intervention,
      expectedRejectionCount: this.expectedRejectionCount,
      eventMetrics: this.eventMetrics,
      ...this.logicEvidence(),
      stateTimeline: this.stateTimeline,
      variables: Object.fromEntries([...this.variables].sort(([left], [right]) => left.localeCompare(right, "en"))),
      aliases: Object.fromEntries([...this.aliases].sort(([left], [right]) => left.localeCompare(right, "en"))),
      bindings: Object.fromEntries([...this.bindings].sort(([left], [right]) => left.localeCompare(right, "en"))),
      assertions: this.assertions,
    });
  }

  private async refreshEvents(deadline = Date.now() + Math.max(this.waitTimeoutMs, 1), targetTick?: number) {
    const started = performance.now();
    try { return await this.drainEvents(deadline, targetTick); }
    finally { this.eventMetrics.elapsedMs += performance.now() - started; }
  }

  private async drainEvents(deadline: number, targetTick?: number) {
    let reachedAt: number | undefined;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) scenarioError("scenario_wait_timeout", "等待事件排空超时");
      this.reliableEvents = true;
      const page = SimulatorEventPageSchema.parse(
        await this.request("events", {
          cursor: this.eventCursor,
          limit: 1_000,
          clientId: this.scenario.clientId,
          ackCursor: this.eventCursor,
          reliable: true,
          ...(targetTick === undefined ? {} : { eventStatus: { targetTick, waitMs: Math.min(16, remaining - 1) } }),
        }, remaining),
      );
      this.eventMetrics.pages++;
      if (!page.items.length) this.eventMetrics.emptyPages++;
      this.eventMetrics.jsonBytes += Buffer.byteLength(JSON.stringify(page));
      if (page.cursor !== this.eventCursor || (page.hasMore && page.nextCursor <= page.cursor)
        || page.nextCursor !== (page.items.at(-1)?.sequence ?? page.cursor)
        || page.items.some((event, i) => event.sequence <= (page.items[i - 1]?.sequence ?? page.cursor))
        || page.status && (page.availableCursor === undefined || page.nextCursor > page.availableCursor
          || page.hasMore !== (page.nextCursor < page.availableCursor))) {
        scenarioError("scenario_invalid_response", "事件页 cursor 与请求不一致");
      }
      for (const event of page.items) {
        if (event.eventType !== "state.delta") continue;
        const delta = SimulatorStateDeltaPayloadSchema.parse(event.payload);
        const previous = this.stateTimeline.at(-1);
        if (previous !== undefined && previous.stateHash !== delta.fromHash) {
          scenarioError("scenario_invalid_response", "状态增量哈希链断裂");
        }
        this.stateTimeline.push({
          epoch: event.epoch,
          tick: event.tick,
          stateHash: delta.toHash,
          hashes: delta.hashes,
          nativeChecksum: delta.nativeChecksum,
          changes: delta.changes,
        });
      }
      this.events.push(...page.items);
      this.eventCursor = page.nextCursor;
      this.eventMetrics.lastCursor = this.eventCursor;
      this.eventMetrics.lastTick = this.stateTimeline.at(-1)?.tick ?? null;
      if (page.status && targetTick !== undefined) {
        if (!page.status.failed && (page.status.epoch !== this.step["epoch"] || !page.status.paused
          || page.status.tick + page.status.stepRemaining !== targetTick))
          scenarioError("session_changed", "步进期间会话或目标 Tick 发生变化", { target: targetTick, ...page.status });
        if (page.status.tick >= targetTick) reachedAt ??= performance.now();
        const checkpoint = this.stateTimeline.at(-1);
        if (!page.hasMore && !page.status.failed && (page.status.stateHash !== checkpoint?.stateHash
          || page.status.tick !== checkpoint.tick || page.status.epoch !== checkpoint.epoch))
          scenarioError("scenario_invalid_response", "事件页状态与增量时间线不一致");
      }
      if (!page.hasMore && page.items.length === 0) {
        await this.captureLogic(deadline);
        if (reachedAt !== undefined) this.eventMetrics.drainMs += performance.now() - reachedAt;
        return page.status;
      }
    }
  }

  private assign(name: string, value: JsonValue): void {
    const definition = this.variableDefinitions.get(name);
    if (definition === undefined) scenarioError("scenario_unknown_variable", `变量未声明：${name}`);
    if (!variableAccepts(definition, value)) {
      scenarioError("scenario_variable_type", `变量 ${name} 需要 ${definition.type} 类型`);
    }
    this.variables.set(name, value);
  }

  private bind(name: string, value: JsonValue): void {
    this.bindings.set(name, value);
    if (this.variableDefinitions.has(name)) this.assign(name, value);
  }

  private variable(name: string): JsonValue {
    const value = this.variables.get(name);
    if (value === undefined) scenarioError("scenario_unknown_variable", `变量未声明：${name}`);
    return value;
  }

  private resolveNumber(value: SimulatorScenarioNumber, name: string): number {
    if (typeof value !== "number" && "numericUnitId" in value) {
      const id = this.resolveUnitId({ alias: value.numericUnitId });
      if (!Number.isSafeInteger(Number(id))) scenarioError("scenario_variable_type", name + " 的对象 ID 超出安全整数范围：" + id);
      return Number(id);
    }
    const resolved = typeof value === "number" ? value : this.variable(value.variable);
    if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
      return scenarioError("scenario_variable_type", `${name} 必须解析为有限数值`);
    }
    return resolved;
  }

  private noteUnit(value: SimulatorScenarioUnitId): void {
    if (typeof value !== "string" && "alias" in value) this.step["alias"] = value.alias;
    const id = this.resolveUnitId(value);
    this.step["unitId"] = id;
    this.step["unitType"] = this.unitTypes.get(id) ?? null;
  }

  private resolveUnitId(value: SimulatorScenarioUnitId): string {
    if (typeof value === "string") return value;
    if ("alias" in value) {
      const id = this.aliases.get(value.alias);
      if (id === undefined) scenarioError("scenario_unknown_alias", `对象别名未声明：${value.alias}`);
      return id;
    }
    const id = this.variable(value.variable);
    if (typeof id !== "string" || !/^\d+$/u.test(id)) {
      return scenarioError("scenario_variable_type", `变量 ${value.variable} 必须是十进制对象 ID`);
    }
    return id;
  }

  private resolveCommand(command: SimulatorScenarioCommand): SimulatorEngineCommand {
    const base = {
      teamId: integer(this.resolveNumber(command.teamId, "teamId"), "teamId", 0, 2_147_483_647),
      unitIds: command.unitIds.map((id) => this.resolveUnitId(id)),
      queued: command.queued,
      clearExistingOrders: command.clearExistingOrders,
    };
    switch (command.kind) {
      case "move":
      case "attackMove":
        return SimulatorEngineCommandSchema.parse({
          ...base,
          kind: command.kind,
          x: this.resolveNumber(command.x, "x"),
          y: this.resolveNumber(command.y, "y"),
        });
      case "attack":
        return SimulatorEngineCommandSchema.parse({
          ...base,
          kind: command.kind,
          targetUnitId: this.resolveUnitId(command.targetUnitId),
        });
      case "stop":
        return SimulatorEngineCommandSchema.parse({ ...base, kind: command.kind });
    }
  }

  private eventScope(scope: {
    readonly sourceUnit?: SimulatorScenarioUnitId | undefined;
    readonly targetUnit?: SimulatorScenarioUnitId | undefined;
    readonly targetTeamId?: number | undefined;
    readonly fromTick?: number | undefined;
    readonly toTick?: number | undefined;
  }): (event: SimulatorEvent) => boolean {
    if (scope.fromTick !== undefined && scope.toTick !== undefined && scope.fromTick > scope.toTick) {
      scenarioError("scenario_invalid_value", "事件起始 Tick 不能大于结束 Tick");
    }
    const source = scope.sourceUnit === undefined ? undefined : this.resolveUnitId(scope.sourceUnit);
    const target = scope.targetUnit === undefined ? undefined : this.resolveUnitId(scope.targetUnit);
    return (event) => {
      const payload = event.payload as Record<string, unknown> | null;
      // 原版把接收者记为 message.received 的 actor，两种消息事件的过滤统一以发送方向为准。
      const sender = event.eventType === "message.received" ? event.target : event.actor;
      const recipient = event.eventType === "message.received" ? event.actor : event.target;
      return (source === undefined || (payload?.["sourceUnitId"] ?? sender?.id) === source) &&
        (target === undefined || (payload?.["targetUnitId"] ?? recipient?.id) === target) &&
        (scope.targetTeamId === undefined || recipient?.teamId === scope.targetTeamId) &&
        (scope.fromTick === undefined || event.tick >= scope.fromTick) &&
        (scope.toTick === undefined || event.tick <= scope.toTick);
    };
  }

  private async operand(operand: SimulatorScenarioOperand): Promise<JsonValue> {
    switch (operand.kind) {
      case "literal":
        return operand.value;
      case "variable":
        return this.variable(operand.name);
      case "numericUnitId":
        return this.resolveNumber({ numericUnitId: operand.name }, "numericUnitId");
      case "alias": {
        const id = this.aliases.get(operand.name);
        if (id === undefined) scenarioError("scenario_unknown_alias", `对象别名未声明：${operand.name}`);
        return id;
      }
      case "state":
        return readJsonPointer(await this.request("state", {}), operand.path);
      case "status":
        return readJsonPointer(await this.request("status", {}), operand.path);
      case "unitField": {
        const unit = SimulatorUnitDetailsSchema.parse(await this.request("unit", { unitId: this.resolveUnitId(operand.unitId) }));
        return unit[operand.field];
      }
      case "boundValue": {
        const value = this.bindings.get(operand.name);
        if (value === undefined) {
          return scenarioError("scenario_unknown_binding", `查询绑定未声明：${operand.name}`);
        }
        return readJsonPointer(value, operand.path);
      }
      case "eventCount":
      case "eventIntervals": {
        const inScope = this.eventScope(operand);
        await this.refreshEvents();
        const events = this.events.filter((event) => inScope(event) &&
          (operand.eventType === undefined || event.eventType === operand.eventType) &&
          (operand.kind === "eventCount"
            ? operand.phase === undefined || event.phase === operand.phase
            : operand.projectileName === undefined || (event.payload as Record<string, unknown> | null)?.["name"] === operand.projectileName));
        if (operand.kind === "eventCount") return events.length;
        return events.slice(1).map((event, index) => event.tick - events[index]!.tick);
      }
      case "aggregate": {
        const collection = readJsonPointer(await this.request("state", {}), operand.path);
        if (!Array.isArray(collection)) {
          return scenarioError("scenario_invalid_value", `聚合路径不是数组：${operand.path}`);
        }
        if (operand.operation === "count") return collection.length;
        const values = collection.map((item) =>
          operand.field === undefined ? item : readJsonPointer(item, operand.field),
        );
        if (values.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
          return scenarioError("scenario_invalid_value", "sum/min/max 只能聚合有限数值字段");
        }
        const numbers = values as number[];
        if (operand.operation === "sum") return numbers.reduce((sum, value) => sum + value, 0);
        if (numbers.length === 0) scenarioError("scenario_invalid_value", `${operand.operation} 不能聚合空数组`);
        return operand.operation === "min" ? Math.min(...numbers) : Math.max(...numbers);
      }
    }
  }

  private scalar(value: unknown): JsonValue {
    if (typeof value === "object" && value !== null && "variable" in value) {
      return this.variable((value as { readonly variable: string }).variable);
    }
    if (typeof value === "object" && value !== null && "alias" in value) {
      const name = (value as { readonly alias: string }).alias;
      const id = this.aliases.get(name);
      if (id === undefined) scenarioError("scenario_unknown_alias", `对象别名未声明：${name}`);
      return id;
    }
    return value as JsonValue;
  }

  private async resolveMutation(mutation: SimulatorScenarioMutation) {
    switch (mutation.kind) {
      case "completeAction":
        return SimulatorMutationPayloadSchema.parse({ kind: mutation.kind, unitId: this.resolveUnitId(mutation.unitId) });
      case "queueAction": {
        const unitId = this.resolveUnitId(mutation.unitId);
        const actionId = mutation.actionSection === undefined ? mutation.actionId : await resolveActionSection(this.request, unitId, mutation.actionSection);
        return SimulatorMutationPayloadSchema.parse({ kind: mutation.kind, unitId, actionId, operation: mutation.operation });
      }
      case "executePositionAction": {
        const unitId = this.resolveUnitId(mutation.unitId);
        const target = mutation.actionSection === undefined ? mutation.target : await resolveActionSection(this.request, unitId, mutation.actionSection);
        return SimulatorMutationPayloadSchema.parse({ kind: mutation.kind, unitId, target, targetKind: mutation.targetKind,
          x: this.resolveNumber(mutation.x, "mutation.x"), y: this.resolveNumber(mutation.y, "mutation.y") });
      }
      case "killUnits":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitIds: mutation.unitIds.map((unitId) => this.resolveUnitId(unitId)),
        });
      case "setUnitProperty":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitId: this.resolveUnitId(mutation.unitId),
          property: mutation.property,
          value: this.resolveNumber(mutation.value, "mutation.value"),
        });
      case "triggerAction":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitId: this.resolveUnitId(mutation.unitId),
          actionName: mutation.actionName,
          ...(mutation.mode ? { mode: mutation.mode } : {}),
        });
      case "resource":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitId: this.resolveUnitId(mutation.unitId),
          resourceName: mutation.resourceName,
          operation: mutation.operation,
          ...(mutation.value === undefined ? {} : { value: this.resolveNumber(mutation.value, "mutation.value") }),
        });
      case "memory":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitId: this.resolveUnitId(mutation.unitId),
          memoryName: mutation.memoryName,
          operation: mutation.operation,
          ...(mutation.value === undefined ? {} : { value: this.scalar(mutation.value) }),
          ...(mutation.index === undefined ? {} : { index: mutation.index }),
          ...(mutation.offset === undefined ? {} : { offset: mutation.offset }),
          ...(mutation.limit === undefined ? {} : { limit: mutation.limit }),
        });
      case "teamTag":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          teamId: integer(this.resolveNumber(mutation.teamId, "teamId"), "teamId", 0, 99),
          operation: mutation.operation,
          tag: mutation.tag,
        });
      case "unitTag":
        return SimulatorMutationPayloadSchema.parse({
          kind: mutation.kind,
          unitId: this.resolveUnitId(mutation.unitId),
          operation: mutation.operation,
          tag: mutation.tag,
        });
      case "freezeAi":
        return SimulatorMutationPayloadSchema.parse({ kind: mutation.kind, frozen: this.scalar(mutation.frozen) });
    }
  }

  private async condition(
    condition: SimulatorScenarioCondition,
    evaluations?: SimulatorScenarioAssertionEvaluation[],
  ): Promise<boolean> {
    switch (condition.kind) {
      case "compare": {
        const bound = condition.left.kind === "boundValue" ? { boundValue: { name: condition.left.name, path: condition.left.path } } : {};
        const left = await this.operand(condition.left);
        const right = await this.operand(condition.right);
        if (condition.operator === "eq" || condition.operator === "ne") {
          const { tolerance } = condition;
          if (tolerance !== undefined && (typeof left !== "number" || typeof right !== "number")) {
            return scenarioError("scenario_condition_type", "公差两侧必须是数值");
          }
          const equal = typeof left === "number" && typeof right === "number" && tolerance !== undefined
            ? Math.abs(left - right) <= tolerance : canonicalJson(left) === canonicalJson(right);
          const passed = condition.operator === "eq" ? equal : !equal;
          evaluations?.push({ ...bound, leftActual: left, operator: condition.operator, rightExpected: right, passed, ...(tolerance === undefined ? {} : { tolerance }) });
          return passed;
        }
        if (typeof left !== "number" || typeof right !== "number") {
          return scenarioError("scenario_condition_type", "lt/lte/gt/gte 两侧必须是数值");
        }
        const passed = condition.operator === "lt" ? left < right
          : condition.operator === "lte" ? left <= right
            : condition.operator === "gt" ? left > right
              : left >= right;
        evaluations?.push({ ...bound, leftActual: left, operator: condition.operator, rightExpected: right, passed });
        return passed;
      }
      case "all":
        for (const item of condition.conditions) if (!(await this.condition(item, evaluations))) return false;
        return true;
      case "any":
        for (const item of condition.conditions) if (await this.condition(item, evaluations)) return true;
        return false;
      case "not":
        return !(await this.condition(condition.condition, evaluations));
      case "unitLogic": {
        const previous = this.step;
        this.step = { ...previous, operation: condition.kind, expression: condition.expression };
        this.noteUnit(condition.unit);
        const result = SimulatorQueryResultSchema.parse(
          await this.request("query", {
            kind: "logicBoolean",
            unitId: this.resolveUnitId(condition.unit),
            expression: condition.expression,
          }),
        );
        this.step = previous;
        evaluations?.push({ leftActual: result.value, operator: "eq", rightExpected: true, passed: result.value });
        return result.value;
      }
    }
  }

  private assertionLinks(condition: SimulatorScenarioCondition): {
    readonly unitIds: readonly string[];
    readonly eventTypes: readonly string[];
    readonly bindings: readonly string[];
  } {
    const unitIds = new Set<string>();
    const eventTypes = new Set<string>();
    const bindings = new Set<string>();
    const operand = (value: SimulatorScenarioOperand): void => {
      if (value.kind === "alias" || value.kind === "numericUnitId") unitIds.add(this.resolveUnitId({ alias: value.name }));
      if (value.kind === "unitField") unitIds.add(this.resolveUnitId(value.unitId));
      if (value.kind === "eventCount" || value.kind === "eventIntervals") {
        eventTypes.add(value.eventType ?? "*");
        if (value.sourceUnit !== undefined) unitIds.add(this.resolveUnitId(value.sourceUnit));
        if (value.targetUnit !== undefined) unitIds.add(this.resolveUnitId(value.targetUnit));
      }
      if (value.kind === "boundValue") bindings.add(value.name);
    };
    const visit = (value: SimulatorScenarioCondition): void => {
      if (value.kind === "compare") {
        operand(value.left);
        operand(value.right);
      } else if (value.kind === "unitLogic") {
        unitIds.add(this.resolveUnitId(value.unit));
      } else if (value.kind === "not") {
        visit(value.condition);
      } else {
        value.conditions.forEach(visit);
      }
    };
    visit(condition);
    const sorted = (values: ReadonlySet<string>) => [...values].sort((left, right) => left.localeCompare(right, "en"));
    return { unitIds: sorted(unitIds), eventTypes: sorted(eventTypes), bindings: sorted(bindings) };
  }

  private countStep(): void {
    this.stepsExecuted += 1;
    if (this.stepsExecuted > this.scenario.limits.maxSteps) {
      scenarioError("scenario_step_limit", "场景总步骤数达到上限");
    }
  }

  private async executeSteps(steps: readonly SimulatorScenarioStep[], branch = "steps"): Promise<Flow> {
    const parent = this.step;
    for (const [index, step] of steps.entries()) {
      const op = step.type === "mutation" ? step.mutation : step.type === "query" ? step.query : null;
      this.step = { stepPath: [parent["stepPath"], branch, index].filter(x => x !== undefined).join("/"), operation: op?.kind ?? step.type };
      const source = parent["source"] ?? this.scenario.stepSources?.[index];
      if (source) this.step["source"] = source;
      if (op && "unitId" in op) this.noteUnit(op.unitId);
      if (op && "actionSection" in op && op.actionSection) this.step["actionSection"] = op.actionSection;
      if ("alias" in step && step.alias) this.step["alias"] = step.alias;
      if (step.type === "mutation" && step.expectRejection) this.step["expectedCode"] = step.expectRejection;
      const flow = await this.executeStep(step);
      this.step = parent;
      if (flow === "break") return flow;
    }
    return "normal";
  }

  private async executeStep(step: SimulatorScenarioStep): Promise<Flow> {
    this.countStep();
    // 只统计执行到的步骤，不因未进入的分支而把自然观察判作调试。
    if (step.type === "mutation" && step.mutation.kind === "triggerAction") this.intervention = "debugTrigger";
    else if (this.intervention === "observation" && (step.type === "spawn" || step.type === "command" || step.type === "unsafe"
      || (step.type === "mutation" && !("operation" in step.mutation && step.mutation.operation === "read"))))
      this.intervention = "directed";
    switch (step.type) {
      case "sequence":
        return this.executeSteps(step.steps);
      case "logicTrace": {
        if(this.tracing) await this.captureLogic();
        const {type,bind,unitId,...options} = step;
        const status = SimulatorLogicStatusSchema.parse(await this.request("trace", jsonPayload({
          kind:"logic", ...options, ...(unitId === undefined ? {} : {unitId:this.resolveUnitId(unitId)}),
        })));
        if (step.action !== "status") this.tracing = step.action === "start";
        if(step.action==="start")this.traceCursor=status.traceCursor;
        if(status.exhausted)this.logicTruncated=true;
        if (bind) this.bind(bind,jsonPayload(status));
        return "normal";
      }
      case "spawn": {
        const payload = SimulatorSpawnPayloadSchema.parse({
          unitType: step.unitType,
          teamId: integer(this.resolveNumber(step.teamId, "teamId"), "teamId", 0, 2_147_483_647),
          x: this.resolveNumber(step.x, "x"),
          y: this.resolveNumber(step.y, "y"),
          direction: this.resolveNumber(step.direction, "direction"),
        });
        const result = SimulatorUnitDetailsSchema.parse(await this.request("spawn", payload));
        this.unitTypes.set(result.unitId, result.unitType);
        if (step.alias !== undefined) this.aliases.set(step.alias, result.unitId);
        if (step.bind !== undefined) this.bind(step.bind, result as JsonValue);
        await this.refreshEvents();
        return "normal";
      }
      case "bindUnit": {
        const { unitType, teamId, tags, hostAlias, slot } = step.selector;
        const unit = await selectSimulatorUnit(this.request, {
          unitType, tags, slot, hostId: hostAlias === undefined ? undefined : this.resolveUnitId({ alias: hostAlias }),
          teamId: teamId === undefined ? undefined : integer(this.resolveNumber(teamId, "selector.teamId"), "selector.teamId", -1, 99),
        }, step.alias, this.stateTimeline.at(-1)?.tick);
        this.unitTypes.set(unit.unitId, unit.unitType);
        this.aliases.set(step.alias, unit.unitId);
        return "normal";
      }
      case "set":
        this.assign(step.name, await this.operand(step.value));
        return "normal";
      case "if":
        return (await this.condition(step.condition)) ? this.executeSteps(step.then, "then") : this.executeSteps(step.else ?? [], "else");
      case "command": {
        const status = await this.status();
        const targetTick = step.targetTick === undefined
          ? status.tick + 1
          : integer(this.resolveNumber(step.targetTick, "targetTick"), "targetTick", 0, 2_147_483_647);
        const effectiveTick = targetTick <= status.tick ? status.tick + 1 : targetTick;
        if (effectiveTick > 2_147_483_647) scenarioError("scenario_tick_overflow", "命令目标 Tick 溢出");
        const count = (this.commandsByTick.get(effectiveTick) ?? 0) + 1;
        if (count > this.scenario.limits.maxCommandsPerTick) {
          scenarioError("scenario_command_limit", `Tick ${effectiveTick} 的命令数达到上限`);
        }
        const result = SimulatorCommandResultSchema.parse(
          await this.request("command", {
            clientId: step.clientId ?? this.scenario.clientId,
            clientSequence: this.clientSequence,
            targetTick,
            command: this.resolveCommand(step.command),
          }),
        );
        if (result.effectiveTick !== effectiveTick) {
          scenarioError("scenario_tick_changed", "会话 Tick 在命令调度期间发生变化");
        }
        this.commandsByTick.set(effectiveTick, count);
        this.clientSequence += 1;
        this.commandsScheduled += 1;
        await this.refreshEvents();
        if (step.bind !== undefined) this.bind(step.bind, result as JsonValue);
        return "normal";
      }
      case "mutation": {
        const payload = await this.resolveMutation(step.mutation);
        if (payload.kind === "queueAction") this.step["actionId"] = payload.actionId;
        if (payload.kind === "executePositionAction") this.step["actionId"] = payload.target;
        let result: JsonValue;
        let rejection: string | null = null;
        try {
          const response = SimulatorMutationResultSchema.parse(await this.request("mutate", payload as JsonValue));
          if (response.kind !== payload.kind) scenarioError("scenario_invalid_response", "变更响应与请求类型不匹配");
          if (payload.kind === "queueAction" && response.kind === "queueAction") {
            if (response.unitId !== payload.unitId || response.actionId !== payload.actionId || response.operation !== payload.operation) {
              scenarioError("scenario_invalid_response", "队列响应与请求目标不匹配");
            }
            if (!response.accepted && !response.failureReason) scenarioError("scenario_invalid_response", "行动拒绝缺少原因码", { result: response });
            if (!response.accepted) rejection = response.failureReason;
          }
          result = response as JsonValue;
        } catch (error) {
          if (!(error instanceof SimulatorRemoteError) || error.code !== step.expectRejection) throw error;
          rejection = error.code;
          result = { code: error.code, message: error.message, details: error.details ?? null };
        }
        if (rejection !== null && !step.expectRejection)
          scenarioError("scenario_action_rejected", "行动意外被拒绝：" + rejection, { remoteCode: rejection, result });
        if (step.expectRejection) {
          const passed = rejection === step.expectRejection;
          this.assertions.push({
            assertionId: "rejection_" + this.stepsExecuted, description: "预期拒绝 " + step.expectRejection,
            tick: this.stateTimeline.at(-1)!.tick, passed, rejection: { ...this.step, result },
            evaluations: [{ operator: "eq", leftActual: rejection, rightExpected: step.expectRejection, passed }],
            unitIds: "unitId" in payload ? [payload.unitId] : [], eventTypes: [], bindings: step.bind ? [step.bind] : [],
          });
          if (!passed) scenarioError("scenario_rejection_mismatch",
            "预期拒绝 " + step.expectRejection + "，实际为 " + (rejection ?? "未拒绝"), { remoteCode: rejection, result });
          this.expectedRejectionCount++;
        }
        if (step.bind !== undefined) this.bind(step.bind, result);
        await this.refreshEvents();
        return "normal";
      }
      case "query": {
        const query = step.query;
        let result: JsonValue;
        if (query.kind === "memory") {
          result = SimulatorMutationResultSchema.parse(await this.request("mutate", {
            kind: "memory",
            unitId: this.resolveUnitId(query.unitId),
            memoryName: query.memoryName,
            operation: "read",
            ...(query.offset === undefined ? {} : { offset: query.offset }),
            ...(query.limit === undefined ? {} : { limit: query.limit }),
          })) as JsonValue;
        } else if (query.kind === "unitActions") {
          const menu = SimulatorUnitActionsResultSchema.parse(await this.request("unit_actions", {
            unitId: this.resolveUnitId(query.unitId),
          }));
          if (query.actionSection) {
            menu.actions = menu.actions.filter(action => action.actionSection === query.actionSection);
            const ids = new Set(menu.actions.map(action => action.actionId));
            menu.buildableUnits = menu.buildableUnits.filter(unit => ids.has(unit.actionId));
          }
          result = menu as JsonValue;
        } else if (query.kind === "unit") {
          result = SimulatorUnitDetailsSchema.parse(await this.request("unit", { unitId: this.resolveUnitId(query.unitId) }));
        } else if (query.kind === "unitRuntime") {
          result = SimulatorUnitRuntimeResultSchema.parse(await this.request("unit_runtime", {
            unitId: this.resolveUnitId(query.unitId),
          })) as JsonValue;
        } else if (query.kind === "projectiles") {
          const { kind: _kind, ...payload } = query;
          result = SimulatorProjectilesResultSchema.parse(
            await this.request("projectiles", jsonPayload(payload)),
          ) as JsonValue;
        } else if (query.kind === "effects") {
          const { kind: _kind, ...payload } = query;
          result = SimulatorEffectsResultSchema.parse(await this.request("effects", jsonPayload(payload))) as JsonValue;
        } else {
          await this.refreshEvents();
          const inScope = this.eventScope(query);
          const cursor = query.cursor ?? 0;
          const limit = query.limit ?? 100;
          const items: SimulatorEvent[] = [];
          let nextCursor = cursor;
          for (const event of this.events) {
            if (event.sequence <= cursor) continue;
            nextCursor = event.sequence;
            if (query.recordIds !== undefined && !query.recordIds.includes(event.recordId)) continue;
            if (query.eventTypes !== undefined && !query.eventTypes.includes(event.eventType)) continue;
            if (query.phases !== undefined && !query.phases.includes(event.phase)) continue;
            if (query.actorIds !== undefined && (event.actor === null || !query.actorIds.includes(event.actor.id))) continue;
            if (query.targetIds !== undefined && (event.target === null || !query.targetIds.includes(event.target.id))) continue;
            if (!inScope(event)) continue;
            items.push(event);
            if (items.length >= limit) break;
          }
          const latestSequence = this.events.at(-1)?.sequence ?? cursor;
          result = SimulatorEventPageSchema.parse({
            cursor,
            nextCursor,
            hasMore: nextCursor < latestSequence,
            retainedBytes: 0,
            items,
          }) as JsonValue;
        }
        this.bind(step.bind, result);
        return "normal";
      }
      case "unsafe": {
        const result = SimulatorUnsafeResultSchema.parse(
          await this.request("unsafe", step.request as unknown as JsonValue),
        );
        if (step.bind !== undefined) this.bind(step.bind, result as JsonValue);
        return "normal";
      }
      case "wait":
        await this.stepTicks(integer(this.resolveNumber(step.ticks, "wait.ticks"), "wait.ticks", 1, 1_000_000));
        return "normal";
      case "waitUntil":
        while (!(await this.condition(step.condition))) {
          const before = await this.status();
          if (before.tick >= step.deadlineTick) {
            scenarioError("scenario_deadline", `waitUntil 在 Tick ${step.deadlineTick} 前未满足`);
          }
          await this.stepTicks(1, before);
        }
        return "normal";
      case "assert": {
        const evaluations: SimulatorScenarioAssertionEvaluation[] = [];
        const passed = await this.condition(step.condition, evaluations);
        const audit: SimulatorScenarioAssertionAudit = {
          assertionId: step.id ?? `assert_${sha256(canonicalJson(step.condition as unknown as JsonValue)).slice(0, 24)}`,
          description: step.message ?? canonicalJson(step.condition as unknown as JsonValue),
          tick: (await this.status()).tick,
          passed,
          evaluations,
          ...this.assertionLinks(step.condition),
        };
        this.assertions.push(audit);
        if (!passed) scenarioError("scenario_assertion_failed", step.message ?? "场景断言失败");
        return "normal";
      }
      case "while": {
        let iterations = 0;
        while (await this.condition(step.condition)) {
          if (step.maxIterations !== undefined && iterations >= step.maxIterations) {
            scenarioError("scenario_iteration_limit", "while 达到 maxIterations");
          }
          if (step.deadlineTick !== undefined && (await this.status()).tick >= step.deadlineTick) {
            scenarioError("scenario_deadline", `while 达到 deadlineTick ${step.deadlineTick}`);
          }
          iterations += 1;
          if ((await this.executeSteps(step.steps, "iteration/" + (iterations - 1) + "/steps")) === "break") break;
        }
        return "normal";
      }
      case "repeat": {
        const count = integer(this.resolveNumber(step.count, "repeat.count"), "repeat.count", 0, 1_000_000);
        if (step.maxIterations !== undefined && count > step.maxIterations) {
          scenarioError("scenario_iteration_limit", "repeat.count 超过 maxIterations");
        }
        for (let index = 0; index < count; index += 1) {
          if (step.deadlineTick !== undefined && (await this.status()).tick >= step.deadlineTick) {
            scenarioError("scenario_deadline", `repeat 达到 deadlineTick ${step.deadlineTick}`);
          }
          if (step.index !== undefined) this.assign(step.index, index);
          if ((await this.executeSteps(step.steps, "iteration/" + index + "/steps")) === "break") break;
        }
        return "normal";
      }
      case "break":
        return "break";
    }
  }

  private async stepTicks(count: number, start?: SimulatorStateCheckpoint): Promise<void> {
    const before = start ?? await this.status();
    if (before.tick > 2_147_483_647 - count) scenarioError("scenario_tick_overflow", "Tick 达到整数上限");
    const target = before.tick + count;
    this.step = { ...this.step, epoch: before.epoch, targetTick: target };
    const receipt = jsonObject(this.guardedSteps
      ? await this.request("guarded_control", { action: "step", count, expectedEpoch: before.epoch, expectedTick: before.tick })
      : await this.request("control", { action: "step", count }), "step");
    if ((this.guardedSteps || "targetTick" in receipt) && receipt["targetTick"] !== target)
      scenarioError("scenario_invalid_response", "步进返回的目标 Tick 无效");
    const deadline = Date.now() + this.waitTimeoutMs;
    for (;;) {
      const status = await this.refreshEvents(deadline, target);
      if (status) {
        if (status.failed) scenarioError("scenario_run_failed", "模拟器步进失败", await this.request("status", {}));
        if (status.tick === target) return;
        if (status.eventBackpressured) await delay(Math.min(10, Math.max(0, deadline - Date.now())));
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) scenarioError("scenario_wait_timeout", `等待 Tick ${target} 超时`);
      const current = await this.status(remaining);
      if (current.epoch !== before.epoch || current.tick > target)
        scenarioError("session_changed", "步进期间会话或目标 Tick 发生变化", { target, tick: current.tick, epoch: current.epoch });
      if (current.tick === target) {
        const started = performance.now();
        try { await this.refreshEvents(deadline); }
        finally { this.eventMetrics.drainMs += performance.now() - started; }
        return;
      }
      await delay(Math.min(10, Math.max(0, deadline - Date.now())));
    }
  }
}

/** 交互条件没有场景事件订阅和跨步骤绑定，使用同一求值器读取实时字段。 */
export function liveCondition(condition: SimulatorScenarioCondition, request: SimulatorScenarioRequest) {
  const check = (value: SimulatorScenarioCondition): void => {
    if (value.kind === "not") check(value.condition);
    if (value.kind === "all" || value.kind === "any") value.conditions.forEach(check);
    if (value.kind === "compare" && [value.left, value.right].some(o => o.kind === "eventCount" || o.kind === "eventIntervals"))
      scenarioError("unsupported_condition", "事件等待需要场景可靠订阅，请使用 sim run");
  };
  check(condition);
  const execution = new ScenarioExecution(SimulatorScenarioSchema.parse({
    schemaVersion: "1.0", name: "until", steps: [{ type: "assert", condition }],
  }), request, 30000);
  return () => execution.observe(condition);
}

export async function executeSimulatorScenario(
  scenarioInput: unknown,
  request: SimulatorScenarioRequest,
  options: { readonly waitTimeoutMs?: number; readonly resumeEvents?: boolean } = {},
): Promise<SimulatorScenarioExecutionResult> {
  const scenario = SimulatorScenarioSchema.parse(scenarioInput);
  return new ScenarioExecution(scenario, request, options.waitTimeoutMs ?? 30_000).run(options.resumeEvents);
}

export async function runSimulatorScenario(
  registrationInput: SimulatorSessionRegistration,
  scenarioInput: unknown,
  options: { readonly timeoutMs?: number; readonly waitTimeoutMs?: number;
    readonly inputs?: { dependencies: SimulatorScenarioRunDependency[]; dependencyHash: string; refreshed?: boolean; snapshotProjectHash?: string | undefined };
    readonly progress?: (tick: number) => void;
  } = {},
): Promise<SimulatorScenarioRunResult> {
  const registration = SimulatorSessionRegistrationSchema.parse(registrationInput);
  const session = openSimulatorSession(registration);
  const inputs = options.inputs;
  const projectHash = inputs?.snapshotProjectHash ?? registration.projectHash;
  const dependencyHash = inputs?.dependencyHash ?? registration.dependencyHash;
  const context = {
    ...(inputs ? {
      inputVerification: inputs.refreshed ? "refreshed" : "host-isolated",
      sources: inputs.dependencies.map(({ sourcePath: _, ...rest }) => rest),
    } : {}),
    sessionId: registration.sessionId,
    projectId: registration.projectId,
    map: registration.map,
    seed: registration.seed,
    protocolVersion: registration.protocolVersion,
    engineBuildHash: registration.engineBuildHash,
    gameVersion: registration.gameVersion,
    ...(projectHash === undefined ? {} : { projectHash }),
    ...(dependencyHash === undefined ? {} : { dependencyHash }),
    ...(registration.initialStateHash === undefined ? {} : { initialStateHash: registration.initialStateHash }),
    ...(registration.opening ? { opening: registration.opening } : {}),
    ...(registration.engineVersion === undefined ? {} : { engineVersion: registration.engineVersion }),
    ...(registration.engineSource === undefined ? {} : { engineSource: registration.engineSource }),
    ...(registration.noNukes === undefined ? {} : { noNukes: registration.noNukes }),
    ...(registration.aiDifficulty === undefined ? {} : { aiDifficulty: registration.aiDifficulty }),
    ...(registration.requestedMap === undefined ? {} : { requestedMap: registration.requestedMap }),
    ...(registration.requestedSeed === undefined ? {} : { requestedSeed: registration.requestedSeed }),
  };
  const metrics = scenarioMetrics();
  const lag = monitorEventLoopDelay({ resolution: 10 });
  const scenario = SimulatorScenarioSchema.parse(scenarioInput);
  lag.enable();
  const result = await new ScenarioExecution(
    scenario,
    async (type, payload, remaining) => {
      const timeoutMs = Math.min(options.timeoutMs ?? 5_000, remaining ?? Infinity);
      if (type === "unsafe") {
        return jsonPayload(await executeUnsafeSimulatorRequest(
          registration,
          SimulatorUnsafePayloadSchema.parse(payload),
          { timeoutMs, metrics },
        ));
      }
      if (!isSimulatorOperation(type)) {
        throw new SimulatorScenarioError("scenario_invalid_operation", `不支持的仿真操作：${type}`);
      }
      const response = await session.execute(type, payload as never, { timeoutMs, metrics });
      if (type === "control" || type === "guarded_control" || type === "status") {
        const status = response as { mods: string[]; tick: number };
        options.progress?.(status.tick);
        if (inputs) {
          const expected = inputs.dependencies.map(dep => dep.id).sort();
          if ((!inputs.refreshed && (inputs.dependencyHash !== registration.dependencyHash || projectHash !== registration.projectHash))
              || JSON.stringify(expected) !== JSON.stringify([...status.mods].sort())) {
            scenarioError("simulator_input_mismatch", "会话来源与本次隔离输入不符", jsonPayload({
              expected, actual: status.mods, fingerprint: inputs.dependencyHash, registered: registration.dependencyHash,
            }));
          }
        }
      }
      if (type === "events") {
        const last = (response as { items: SimulatorEvent[] }).items.at(-1);
        if (last) options.progress?.(last.tick);
      }
      return response as JsonValue;
    },
    options.waitTimeoutMs ?? 30_000, metrics,
  ).run(true).finally(() => {
    lag.disable();
    if (lag.count) metrics.eventLoopWaitMs = Math.max(0, (lag.mean / 1e6 - 10) * lag.count);
  }).catch(error => {
    const evidence = simulatorScenarioFailureEvidence(error);
    if (error instanceof SimulatorScenarioError && evidence) {
      throw new SimulatorScenarioError(error.code, error.message, jsonPayload({
        ...jsonObject(error.details, "details"), evidence: { ...jsonObject(evidence, "evidence"), ...context, eventMetrics: metrics,
          ...(inputs?.refreshed ? { consistencyProofAvailable: false } : {}),
          ...(error.code === "simulator_input_mismatch" ? { consistencyProofAvailable: false, inputVerification: "mismatch" } : {}) },
      }));
    }
    throw error;
  });
  return { ...result, ...context, consistencyProofAvailable: result.consistencyProofAvailable && !inputs?.refreshed };
}

const STATE_HASH_SUBSYSTEMS = [
  "engine",
  "teams",
  "units",
  "projectiles",
  "ai",
  "paths",
  "tasks",
  "commands",
  "rng",
  "modRuntime",
  "overall",
] as const;

function checkpointSummary(
  checkpoint: SimulatorStateCheckpoint | undefined,
): Omit<SimulatorStateCheckpoint, "changes"> | null {
  if (checkpoint === undefined) return null;
  return {
    epoch: checkpoint.epoch,
    tick: checkpoint.tick,
    stateHash: checkpoint.stateHash,
    hashes: checkpoint.hashes,
    nativeChecksum: checkpoint.nativeChecksum,
  };
}

export function compareSimulatorScenarioResults(
  baseline: SimulatorScenarioExecutionResult,
  candidate: SimulatorScenarioExecutionResult,
): SimulatorScenarioComparison {
  if (baseline.tainted
    || candidate.tainted
    || !baseline.consistencyProofAvailable
    || !candidate.consistencyProofAvailable) {
    throw new SimulatorScenarioError("consistency_proof_unavailable", "tainted 会话不能用于一致性证明");
  }
  const checkpointCount = Math.max(baseline.stateTimeline.length, candidate.stateTimeline.length);
  for (let index = 0; index < checkpointCount; index += 1) {
    const baselineCheckpoint = baseline.stateTimeline[index];
    const candidateCheckpoint = candidate.stateTimeline[index];
    if (baselineCheckpoint === undefined || candidateCheckpoint === undefined) {
      return {
        consistent: false,
        checkpointsCompared: index,
        firstDifference: {
          reason: "checkpoint_missing",
          checkpointIndex: index,
          subsystem: null,
          baseline: checkpointSummary(baselineCheckpoint),
          candidate: checkpointSummary(candidateCheckpoint),
          fields: [],
        },
      };
    }
    if (
      baselineCheckpoint.epoch !== candidateCheckpoint.epoch
      || baselineCheckpoint.tick !== candidateCheckpoint.tick
    ) {
      return {
        consistent: false,
        checkpointsCompared: index,
        firstDifference: {
          reason: "position_mismatch",
          checkpointIndex: index,
          subsystem: null,
          baseline: checkpointSummary(baselineCheckpoint),
          candidate: checkpointSummary(candidateCheckpoint),
          fields: [],
        },
      };
    }
    if (baselineCheckpoint.stateHash === candidateCheckpoint.stateHash) continue;

    const baselineChanges = new Map(baselineCheckpoint.changes.map((change) => [change.path, change]));
    const candidateChanges = new Map(candidateCheckpoint.changes.map((change) => [change.path, change]));
    const paths = [...new Set([...baselineChanges.keys(), ...candidateChanges.keys()])]
      .sort((left, right) => left.localeCompare(right, "en"));
    const fields: SimulatorScenarioFieldDifference[] = [];
    for (const path of paths) {
      const baselineChange = baselineChanges.get(path);
      const candidateChange = candidateChanges.get(path);
      if (
        baselineChange !== undefined
        && candidateChange !== undefined
        && canonicalJson(baselineChange.before) === canonicalJson(candidateChange.before)
        && canonicalJson(baselineChange.after) === canonicalJson(candidateChange.after)
      ) {
        continue;
      }
      fields.push({
        path,
        baseline: baselineChange ?? null,
        candidate: candidateChange ?? null,
      });
    }
    return {
      consistent: false,
      checkpointsCompared: index,
      firstDifference: {
        reason: "state_mismatch",
        checkpointIndex: index,
        subsystem: STATE_HASH_SUBSYSTEMS.find(
          (subsystem) => baselineCheckpoint.hashes[subsystem] !== candidateCheckpoint.hashes[subsystem],
        ) ?? null,
        baseline: checkpointSummary(baselineCheckpoint),
        candidate: checkpointSummary(candidateCheckpoint),
        fields,
      },
    };
  }
  return { consistent: true, checkpointsCompared: checkpointCount, firstDifference: null };
}

export interface LoadedSimulatorScenario {
  readonly path: string;
  readonly projectPath: string;
  readonly scenario: SimulatorScenario;
  readonly hash: string;
}

export async function loadSimulatorScenarioFile(root: string, input: string): Promise<LoadedSimulatorScenario> {
  const projectRoot = await realpath(root);
  const scenarioPath = (path: string): string => relative(projectRoot, path).replaceAll("\\", "/");
  const isScene = (path: string): boolean => /^(?:tests\/simulator|\.rwmod\/simulator\/scenarios)\/.+\.rwsim\.json$/iu.test(path);
  const requestedPath = resolve(root, input);
  const requestedRelative = relative(resolve(root), requestedPath).replaceAll("\\", "/");
  if (!isScene(requestedRelative)) {
    const filename = basename(requestedRelative).replace(/(?:\.rwsim)?\.json$/iu, "") || "scenario";
    const hint = /^\.rwmod\/refactor\/.+\.rwsim\.json$/u.test(requestedRelative)
      ? `，可使用 sim scenario-import ${JSON.stringify(requestedRelative)}` : "";
    throw new SimulatorScenarioError("scenario_invalid_path", `场景须位于 tests/simulator/ 或 .rwmod/simulator/scenarios/，例如 .rwmod/simulator/scenarios/${filename}.rwsim.json${hint}`);
  }
  let path: string;
  let parsed: unknown;
  try {
    path = await realpath(requestedPath);
    if (!isScene(scenarioPath(path))) throw new SimulatorScenarioError("scenario_invalid_path", `场景实际路径不在允许的目录内：${input}`);
    parsed = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, ""));
  } catch (error) {
    if (error instanceof SyntaxError) throw new SimulatorScenarioError("scenario_invalid_json", `场景不是有效 JSON：${input}`);
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR")) {
      throw new SimulatorScenarioError("scenario_missing", `找不到场景文件：${input}`);
    }
    throw error;
  }
  const expanded = await expandScenarioFragments(projectRoot, scenarioPath(path), parsed, scenarioError);
  parsed = expanded.input;
  const checked = SimulatorScenarioSchema.safeParse(parsed);
  if (!checked.success) {
    // 只展开与实际步骤类型相符的联合分支，避免整棵 Zod 错误树掩盖字段路径。
    let issue = checked.error.issues[0]!;
    while (issue.code === "invalid_union") {
      const branch = issue.unionErrors.find(error => !error.issues.some(i => i.code === "invalid_literal"
        && (i.path.at(-1) === "type" || i.path.at(-1) === "kind")));
      if (!branch?.issues[0]) break;
      issue = branch.issues[0];
    }
    const field = issue.path.join(".");
    const value = issue.path.reduce<unknown>((item, key) =>
      item && typeof item === "object" && Object.hasOwn(item, key) ? (item as Record<string, unknown>)[key] : undefined, parsed);
    const actual = (JSON.stringify(value) ?? "未提供").slice(0, 160);
    const source = issue.path[0] === "steps" && typeof issue.path[1] === "number" ? expanded.stepSources?.[issue.path[1]] : undefined;
    const where = source ? source.path + " steps/" + source.step + "，" : "";
    throw new SimulatorScenarioError("scenario_invalid_schema", where + "场景字段 " + (field || "根对象")
      + " 无效，实际值 " + actual + "，" + issue.message, { field, actual, rule: issue.message, ...(source && { source }) });
  }
  const scenario = checked.data;
  const payload = JSON.parse(JSON.stringify(scenario)) as JsonValue;
  return {
    path,
    projectPath: relative(projectRoot, path).replaceAll("\\", "/"),
    scenario,
    hash: sha256(canonicalJson(payload)),
  };
}


export function summarizeSimulatorScenarioEvidence(input: unknown): Record<string, JsonValue> {
  const { stateTimeline, variables, aliases, bindings, logicEvents, logicTruncated, ...summary } = input as Record<string, JsonValue>;
  const checkpoints = Array.isArray(stateTimeline) ? stateTimeline : [];
  const checkpoint = (item: JsonValue | undefined): JsonValue => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const { changes: _changes, ...location } = item;
    return location;
  };
  return {
    ...summary,
    checkpointCount: checkpoints.length,
    initialCheckpoint: checkpoint(checkpoints[0]),
    finalCheckpoint: checkpoint(checkpoints.at(-1)),
    variableCount: Object.keys(variables ?? {}).length,
    aliasCount: Object.keys(aliases ?? {}).length,
    bindingCount: Object.keys(bindings ?? {}).length,
    observedOnlyBindings: Object.keys(bindings ?? {}).filter(name => !Array.isArray(summary["assertions"]) ||
      !summary["assertions"].some(item => item && typeof item === "object" && !Array.isArray(item) &&
        Array.isArray(item["bindings"]) && item["bindings"].includes(name))),
  };
}

export function simulatorScenarioFailureEvidence(error: unknown): JsonValue | null {
  return error instanceof SimulatorScenarioError && typeof error.details === "object"
    && error.details !== null && !Array.isArray(error.details) ? error.details["evidence"] ?? null : null;
}

/** 全量检查点、绑定与变量集中写入一次压缩证据文件。 */
export async function writeSimulatorScenarioEvidence(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, gzipSync(JSON.stringify(value)), { flag: "wx" });
    await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
