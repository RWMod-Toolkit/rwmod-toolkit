import {
  BattleProbeSchema, BattleResultSchema,
  JsonValueSchema, GuardedQueueSchema, GuardedStepSchema, LiveInspectSchema, LiveSnapshotSchema,
  SimulatorCommandPayloadSchema,
  SimulatorAudioPayloadSchema,
  SimulatorAudioResultSchema,
  SimulatorCommandResultSchema,
  SimulatorControlPayloadSchema,
  SimulatorEffectsPayloadSchema,
  SimulatorEffectsResultSchema,
  SimulatorEventPageSchema,
  SimulatorEventsPayloadSchema,
  SimulatorMutationPayloadSchema,
  SimulatorMutationResultSchema,
  SimulatorPathNodeTracePageSchema,
  SimulatorProjectilesPayloadSchema,
  SimulatorProjectilesResultSchema,
  SimulatorQueryPayloadSchema,
  SimulatorQueryResultSchema,
  SimulatorReloadResultSchema,
  SimulatorSpawnPayloadSchema,
  SimulatorStateSchema,
  SimulatorTickMetricsPayloadSchema,
  SimulatorTickMetricsResultSchema,
  SimulatorStatusSchema,
  SimulatorSyncPayloadSchema,
  SimulatorSyncResultSchema,
  SimulatorTraceEventPageSchema,
  SimulatorTracePayloadSchema,
  SimulatorLogicStatusSchema,
  SimulatorUnsafePayloadSchema,
  SimulatorUnsafeResultSchema,
  SimulatorUnitActionsResultSchema,
  SimulatorActionsPayloadSchema,
  SimulatorGuiPayloadSchema,
  SimulatorGuiResultSchema,
  SimulatorUnitDetailsSchema,
  SimulatorUnitPayloadSchema,
  SimulatorUnitRuntimePayloadSchema,
  SimulatorUnitRuntimeResultSchema,
  SimulatorUnitsPayloadSchema,
  SimulatorUnitsResultSchema,
  type JsonValue,
  type SimulatorCommandPayload,
  type SimulatorCommandResult,
  type SimulatorControlPayload,
  type SimulatorEffectsPayload,
  type SimulatorEffectsResult,
  type SimulatorEventPage,
  type SimulatorEventsPayload,
  type SimulatorMutationPayload,
  type SimulatorMutationResult,
  type SimulatorPathNodeTracePage,
  type SimulatorProjectilesPayload,
  type SimulatorProjectilesResult,
  type SimulatorQueryPayload,
  type SimulatorQueryResult,
  type SimulatorReloadResult,
  type SimulatorSessionRegistration,
  type SimulatorSpawnPayload,
  type SimulatorState,
  type SimulatorStatus,
  type SimulatorSyncPayload,
  type SimulatorSyncResult,
  type SimulatorTraceEventPage,
  type SimulatorTracePayload,
  type SimulatorUnsafePayload,
  type SimulatorUnsafeResult,
  type SimulatorUnitActionsResult,
  type SimulatorUnitDetails,
  type SimulatorUnitPayload,
  type SimulatorUnitRuntimePayload,
  type SimulatorUnitRuntimeResult,
  type SimulatorUnitsPayload,
  type SimulatorUnitsResult,
} from "@rwmod/schema";
import { sendSimulatorRequest, type simulatorTransportMetrics } from "./simulator-client.js";

type TraceResult = SimulatorPathNodeTracePage | SimulatorTraceEventPage | ReturnType<typeof SimulatorLogicStatusSchema.parse>;
type EmptyPayload = Readonly<Record<string, never>>;

export interface SimulatorOperationMap {
  readonly audio: { readonly input: ReturnType<typeof SimulatorAudioPayloadSchema.parse>; readonly result: ReturnType<typeof SimulatorAudioResultSchema.parse> };
  readonly ping: { readonly input: EmptyPayload; readonly result: SimulatorStatus };
  readonly status: { readonly input: EmptyPayload; readonly result: SimulatorStatus };
  readonly battle_probe: { input: ReturnType<typeof BattleProbeSchema.parse>; result: ReturnType<typeof BattleResultSchema.parse> };
  readonly tick_metrics: { readonly input: ReturnType<typeof SimulatorTickMetricsPayloadSchema.parse>; readonly result: ReturnType<typeof SimulatorTickMetricsResultSchema.parse> };
  readonly state: { readonly input: EmptyPayload; readonly result: SimulatorState };
  readonly events: { readonly input: SimulatorEventsPayload; readonly result: SimulatorEventPage };
  readonly query: { readonly input: SimulatorQueryPayload; readonly result: SimulatorQueryResult };
  readonly unit: { readonly input: SimulatorUnitPayload; readonly result: SimulatorUnitDetails };
  readonly units: { readonly input: SimulatorUnitsPayload; readonly result: SimulatorUnitsResult };
  readonly unit_actions: { readonly input: ReturnType<typeof SimulatorActionsPayloadSchema.parse>; readonly result: SimulatorUnitActionsResult };
  readonly gui: { readonly input: ReturnType<typeof SimulatorGuiPayloadSchema.parse>; readonly result: ReturnType<typeof SimulatorGuiResultSchema.parse> };
  readonly unit_runtime: { readonly input: SimulatorUnitRuntimePayload; readonly result: SimulatorUnitRuntimeResult };
  readonly projectiles: { readonly input: SimulatorProjectilesPayload; readonly result: SimulatorProjectilesResult };
  readonly effects: { readonly input: SimulatorEffectsPayload; readonly result: SimulatorEffectsResult };
  readonly trace: {
    readonly input: SimulatorTracePayload;
    readonly result: TraceResult;
  };
  readonly command: { readonly input: SimulatorCommandPayload; readonly result: SimulatorCommandResult };
  readonly spawn: { readonly input: SimulatorSpawnPayload; readonly result: SimulatorUnitDetails };
  readonly mutate: { readonly input: SimulatorMutationPayload; readonly result: SimulatorMutationResult };
  readonly guarded_control: { input: ReturnType<typeof GuardedStepSchema.parse>; result: SimulatorStatus };
  readonly guarded_mutate: { input: ReturnType<typeof GuardedQueueSchema.parse>; result: SimulatorMutationResult };
  readonly inspect: { input: ReturnType<typeof LiveInspectSchema.parse>; result: ReturnType<typeof LiveSnapshotSchema.parse> };
  readonly control: { readonly input: SimulatorControlPayload; readonly result: SimulatorStatus };
  readonly sync: { readonly input: SimulatorSyncPayload; readonly result: SimulatorSyncResult };
  readonly reload_units: { readonly input: EmptyPayload; readonly result: SimulatorReloadResult };
  readonly quick_reload: { readonly input: EmptyPayload; readonly result: SimulatorReloadResult };
}

export type SimulatorOperation = keyof SimulatorOperationMap;
export type SimulatorOperationInput<O extends SimulatorOperation> = SimulatorOperationMap[O]["input"];
export type SimulatorOperationResult<O extends SimulatorOperation> = SimulatorOperationMap[O]["result"];

export interface SimulatorExecuteOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onSent?: () => void;
  readonly metrics?: ReturnType<typeof simulatorTransportMetrics>;
}

export interface SimulatorSession {
  readonly registration: SimulatorSessionRegistration;
  execute<O extends SimulatorOperation>(
    operation: O,
    input: SimulatorOperationInput<O>,
    options?: SimulatorExecuteOptions,
  ): Promise<SimulatorOperationResult<O>>;
}

interface OperationCodec {
  readonly input: { parse(input: unknown): unknown };
  readonly result: { parse(input: unknown): unknown };
}

const EmptyPayloadSchema = {
  parse(input: unknown): EmptyPayload {
    if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).length !== 0) {
      throw new TypeError("仿真空 payload 必须是不含属性的对象");
    }
    return {};
  },
};
const TraceResultSchema = {
  parse(input: unknown): TraceResult {
    if (typeof input === "object" && input !== null && !Array.isArray(input) && "kind" in input) {
      if (input.kind === "logic") return SimulatorLogicStatusSchema.parse(input);
      return input.kind === "pathNodes"
        ? SimulatorPathNodeTracePageSchema.parse(input)
        : SimulatorTraceEventPageSchema.parse(input);
    }
    throw new TypeError("仿真 trace 结果缺少 kind");
  },
};

const OPERATION_CODECS: Readonly<Record<SimulatorOperation, OperationCodec>> = {
  audio: { input: SimulatorAudioPayloadSchema, result: SimulatorAudioResultSchema },
  ping: { input: EmptyPayloadSchema, result: SimulatorStatusSchema },
  status: { input: EmptyPayloadSchema, result: SimulatorStatusSchema },
  battle_probe: { input: BattleProbeSchema, result: BattleResultSchema },
  tick_metrics: { input: SimulatorTickMetricsPayloadSchema, result: SimulatorTickMetricsResultSchema },
  state: { input: EmptyPayloadSchema, result: SimulatorStateSchema },
  events: { input: SimulatorEventsPayloadSchema, result: SimulatorEventPageSchema },
  query: { input: SimulatorQueryPayloadSchema, result: SimulatorQueryResultSchema },
  unit: { input: SimulatorUnitPayloadSchema, result: SimulatorUnitDetailsSchema },
  units: { input: SimulatorUnitsPayloadSchema, result: SimulatorUnitsResultSchema },
  unit_actions: { input: SimulatorActionsPayloadSchema, result: SimulatorUnitActionsResultSchema },
  gui: { input: SimulatorGuiPayloadSchema, result: SimulatorGuiResultSchema },
  unit_runtime: { input: SimulatorUnitRuntimePayloadSchema, result: SimulatorUnitRuntimeResultSchema },
  projectiles: { input: SimulatorProjectilesPayloadSchema, result: SimulatorProjectilesResultSchema },
  effects: { input: SimulatorEffectsPayloadSchema, result: SimulatorEffectsResultSchema },
  trace: { input: SimulatorTracePayloadSchema, result: TraceResultSchema },
  command: { input: SimulatorCommandPayloadSchema, result: SimulatorCommandResultSchema },
  spawn: { input: SimulatorSpawnPayloadSchema, result: SimulatorUnitDetailsSchema },
  mutate: { input: SimulatorMutationPayloadSchema, result: SimulatorMutationResultSchema },
  guarded_control: { input: GuardedStepSchema, result: SimulatorStatusSchema },
  guarded_mutate: { input: GuardedQueueSchema, result: SimulatorMutationResultSchema },
  inspect: { input: LiveInspectSchema, result: LiveSnapshotSchema },
  control: { input: SimulatorControlPayloadSchema, result: SimulatorStatusSchema },
  sync: { input: SimulatorSyncPayloadSchema, result: SimulatorSyncResultSchema },
  reload_units: { input: EmptyPayloadSchema, result: SimulatorReloadResultSchema },
  quick_reload: { input: EmptyPayloadSchema, result: SimulatorReloadResultSchema },
};

export function isSimulatorOperation(input: string): input is SimulatorOperation {
  return Object.hasOwn(OPERATION_CODECS, input);
}

function asJsonValue(value: unknown): JsonValue {
  return JsonValueSchema.parse(value);
}

export function openSimulatorSession(registration: SimulatorSessionRegistration): SimulatorSession {
  return {
    registration,
    async execute<O extends SimulatorOperation>(
      operation: O,
      input: SimulatorOperationInput<O>,
      options: SimulatorExecuteOptions = {},
    ): Promise<SimulatorOperationResult<O>> {
      const codec = OPERATION_CODECS[operation];
      const command = codec.input.parse(input) as SimulatorOperationInput<O>;
      // 老引擎会忽略额外字段。使用独立请求种类，避免把有条件触发静默降级成直调。
      const conditional = operation === "mutate" && "kind" in command && command.kind === "triggerAction" && command.mode === "conditional";
      const payload = asJsonValue(conditional ? { ...command, kind: "triggerConditionalAction" } : command);
      const result = await sendSimulatorRequest(
        registration,
        operation,
        payload,
        options.timeoutMs ?? 5_000,
        options.signal,
        options.onSent,
        true,
        options.metrics,
      );
      const parsed = codec.result.parse(result) as SimulatorOperationResult<O>;
      if (conditional && (!("kind" in parsed) || parsed.kind !== "triggerAction" || parsed.mode !== "conditional")) {
        throw new Error("模拟器未返回条件执行回执");
      }
      const offset = "offset" in input ? input.offset : undefined;
      if ((operation === "units" && offset !== undefined) ||
          (operation === "unit_actions" && (offset !== undefined || "limit" in input && input.limit !== undefined))) {
        if (!("offset" in parsed) || parsed.offset !== (offset ?? 0)) {
          throw new Error("模拟器未返回请求的分页，请更新运行中的模拟器");
        }
      }
      if (operation === "gui" && (!("action" in input) || !("action" in parsed) || input.action !== parsed.action)) {
        throw new Error("模拟器窗口操作与响应不匹配");
      }
      if (operation === "audio" && "action" in input) {
        const audio = parsed as SimulatorOperationResult<"audio">;
        if ((input.action === "read" || input.action === "export") && !audio.events) throw new Error("模拟器未返回声音事件");
        if (input.action === "export" && (!audio.wavBase64 || !audio.clip) && !audio.unavailableReason)
          throw new Error("模拟器未返回声音片段或不可用原因");
      }
      return parsed;
    },
  };
}

export async function executeUnsafeSimulatorRequest(
  registration: SimulatorSessionRegistration,
  input: SimulatorUnsafePayload,
  options: SimulatorExecuteOptions = {},
): Promise<SimulatorUnsafeResult> {
  const payload = asJsonValue(SimulatorUnsafePayloadSchema.parse(input));
  const result = await sendSimulatorRequest(
    registration,
    "unsafe",
    payload,
    options.timeoutMs ?? 5_000,
    options.signal,
    options.onSent,
    true,
    options.metrics,
  );
  return SimulatorUnsafeResultSchema.parse(result);
}
