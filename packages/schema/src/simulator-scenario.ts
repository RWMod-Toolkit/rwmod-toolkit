import { z } from "zod";
import { JsonPrimitiveSchema, JsonValueSchema, RelativePathSchema, Sha256Schema } from "./common.js";
import { SimulatorAiDifficultySchema, SimulatorModIdSchema } from "./project.js";
import {
  SimulatorSessionRegistrationSchema,
  SimulatorMemoryOperationSchema,
  SimulatorMemoryScalarValueSchema,
  SimulatorEffectsPayloadSchema,
  SimulatorTickMetricsResultSchema,
  SimulatorUnitDetailsSchema,
  SimulatorEventsFilterSchema,
  SimulatorLogicTraceSchema,
  SimulatorProjectilesPayloadSchema,
  SimulatorResourceOperationSchema,
  SimulatorSpawnPayloadSchema,
  SimulatorTagOperationSchema,
  SimulatorUnitPropertySchema,
  SimulatorUnsafePayloadSchema,
  type SimulatorUnsafePayload,
} from "./simulator.js";

export const SIMULATOR_SCENARIO_VERSION = "1.0" as const;

const ScenarioNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, "标识符应以英文字母或下划线开头，仅含英文字母、数字或下划线，最多 128 字符，例如 slot_1");
const LogicBooleanExpressionSchema = z.string().min(1).max(4096).refine(
  (value) => !/\bself\.memory\./iu.test(value),
  { message: "单位 Memory 必须使用 memory.<name>，不能使用 self.memory.<name>" },
);
const JsonPointerSchema = z
  .string()
  .max(4096)
  .regex(/^(?:\/(?:[^~/]|~[01])*)*$/u, "必须是 JSON Pointer");

export const SimulatorScenarioVariableSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("number"), value: z.number().finite() }).strict(),
  z.object({ type: z.literal("string"), value: z.string() }).strict(),
  z.object({ type: z.literal("boolean"), value: z.boolean() }).strict(),
  z.object({ type: z.literal("json"), value: JsonValueSchema }).strict(),
]);

export const SimulatorScenarioNumberSchema = z.union([
  z.object({ numericUnitId: ScenarioNameSchema }).strict(),
  z.number().finite(),
  z.object({ variable: ScenarioNameSchema }).strict(),
]);

export const SimulatorScenarioUnitIdSchema = z.union([
  z.string().regex(/^\d+$/u),
  z.object({ alias: ScenarioNameSchema }).strict(),
  z.object({ variable: ScenarioNameSchema }).strict(),
]);

const SimulatorScenarioMutationScalarSchema = z.union([
  SimulatorMemoryScalarValueSchema,
  z.array(z.number().finite()).max(10_001),
  z.array(z.boolean()).max(10_001),
  z.array(z.union([z.string().regex(/^\d+$/u), z.null()])).max(10_001),
  z.object({ variable: ScenarioNameSchema }).strict(),
  z.object({ alias: ScenarioNameSchema }).strict(),
]);
const SimulatorScenarioTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes(",") && !/[\r\n]/u.test(value), "标签名不能包含逗号或换行");

export const SimulatorScenarioMutationSchema = z.union([
  z.object({ kind: z.literal("completeAction"), unitId: SimulatorScenarioUnitIdSchema }).strict(),
  z.object({
    kind: z.literal("queueAction"),
    unitId: SimulatorScenarioUnitIdSchema,
    actionId: z.string().trim().min(1).max(512).optional(),
    actionSection: z.string().trim().regex(/^action_.+/u).optional(),
    operation: z.enum(["enqueue", "cancel"]).default("enqueue"),
  }).strict().refine((value) => (value.actionId === undefined) !== (value.actionSection === undefined), "必须明确提供 actionId 或 actionSection"),
  z.object({
    kind: z.literal("executePositionAction"),
    unitId: SimulatorScenarioUnitIdSchema,
    targetKind: z.enum(["action", "build"]),
    target: z.string().trim().min(1).max(512).optional(),
    actionSection: z.string().trim().regex(/^action_.+/u).optional(),
    x: SimulatorScenarioNumberSchema,
    y: SimulatorScenarioNumberSchema,
  }).strict().refine((value) => (value.target === undefined) !== (value.actionSection === undefined)
    && (value.actionSection === undefined || value.targetKind === "action"), "必须明确提供 target 或行动节 actionSection"),
  z.object({
    kind: z.literal("killUnits"),
    unitIds: z.array(SimulatorScenarioUnitIdSchema).min(1).max(10_000),
  }).strict(),
  z.object({
    kind: z.literal("setUnitProperty"),
    unitId: SimulatorScenarioUnitIdSchema,
    property: SimulatorUnitPropertySchema,
    value: SimulatorScenarioNumberSchema,
  }).strict(),
  z.object({
    kind: z.literal("triggerAction"),
    unitId: SimulatorScenarioUnitIdSchema,
    actionName: z.string().trim().min(1).max(512),
    mode: z.enum(["direct", "conditional"]).optional(),
  }).strict(),
  z.object({
    kind: z.literal("resource"),
    unitId: SimulatorScenarioUnitIdSchema,
    resourceName: z.string().trim().min(1).max(512),
    operation: SimulatorResourceOperationSchema,
    value: SimulatorScenarioNumberSchema.optional(),
  }).strict().superRefine((value, context) => {
    if (value.operation === "read" && value.value !== undefined) {
      context.addIssue({ code: "custom", message: "resource read 不接受 value", path: ["value"] });
    }
    if (value.operation !== "read" && value.value === undefined) {
      context.addIssue({ code: "custom", message: "resource 写操作必须提供 value", path: ["value"] });
    }
  }),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorScenarioUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: SimulatorMemoryOperationSchema,
    value: SimulatorScenarioMutationScalarSchema.optional(),
    index: z.number().int().min(0).max(10_000).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  }).strict().superRefine((value, context) => {
    if (["read", "clear", "shrink"].includes(value.operation) && value.value !== undefined) {
      context.addIssue({ code: "custom", message: "memory read 不接受 value", path: ["value"] });
    }
    if (["set", "setElement", "append"].includes(value.operation) && value.value === undefined) {
      context.addIssue({ code: "custom", message: "memory 写操作必须提供 value", path: ["value"] });
    }
    if (value.operation === "setElement" && value.index === undefined) {
      context.addIssue({ code: "custom", message: "setElement 必须提供 index", path: ["index"] });
    }
  }),
  z.object({
    kind: z.literal("teamTag"),
    teamId: SimulatorScenarioNumberSchema,
    operation: SimulatorTagOperationSchema,
    tag: SimulatorScenarioTagSchema,
  }).strict(),
  z.object({
    kind: z.literal("unitTag"),
    unitId: SimulatorScenarioUnitIdSchema,
    operation: SimulatorTagOperationSchema,
    tag: SimulatorScenarioTagSchema,
  }).strict(),
  z.object({
    kind: z.literal("freezeAi"),
    frozen: z.union([z.boolean(), z.object({ variable: ScenarioNameSchema }).strict()]),
  }).strict(),
]);

export type SimulatorScenarioMutation = z.infer<typeof SimulatorScenarioMutationSchema>;

export const SimulatorScenarioUnitFieldSchema = SimulatorUnitDetailsSchema.keyof();
const scenarioEventScope = {
  sourceUnit: SimulatorScenarioUnitIdSchema.optional(),
  targetUnit: SimulatorScenarioUnitIdSchema.optional(),
  targetTeamId: z.number().int().min(-1).max(99).optional(),
  fromTick: z.number().int().nonnegative().optional(),
  toTick: z.number().int().nonnegative().optional(),
};

export const SimulatorScenarioOperandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: JsonValueSchema }).strict(),
  z.object({ kind: z.literal("variable"), name: ScenarioNameSchema }).strict(),
  z.object({ kind: z.literal("alias"), name: ScenarioNameSchema }).strict(),
  z.object({ kind: z.literal("numericUnitId"), name: ScenarioNameSchema }).strict(),
  z.object({ kind: z.literal("state"), path: JsonPointerSchema }).strict(),
  z.object({ kind: z.literal("status"), path: JsonPointerSchema }).strict(),
  z.object({ kind: z.literal("unitField"), unitId: SimulatorScenarioUnitIdSchema, field: SimulatorScenarioUnitFieldSchema }).strict(),
  z.object({ kind: z.literal("boundValue"), name: ScenarioNameSchema, path: JsonPointerSchema }).strict(),
  z
    .object({
      kind: z.literal("eventCount"),
      ...scenarioEventScope,
      eventType: z.string().min(1).max(256).optional(),
      phase: z
        .enum([
          "session",
          "load",
          "command",
          "world",
          "combat",
          "economy",
          "logic",
          "ai",
          "map",
          "state",
          "render",
          "trace",
        ])
        .optional(),
    })
    .strict(),
  z.object({
    kind: z.literal("eventIntervals"),
    eventType: z.string().min(1).max(256),
    ...scenarioEventScope,
    projectileName: z.string().min(1).max(512).optional(),
  }).strict(),
  z
    .object({
      kind: z.literal("aggregate"),
      path: JsonPointerSchema,
      field: JsonPointerSchema.optional(),
      operation: z.enum(["count", "sum", "min", "max"]),
    })
    .strict(),
]);

export type SimulatorScenarioOperand = z.infer<typeof SimulatorScenarioOperandSchema>;
export type SimulatorScenarioNumber = z.infer<typeof SimulatorScenarioNumberSchema>;
export type SimulatorScenarioUnitId = z.infer<typeof SimulatorScenarioUnitIdSchema>;

export type SimulatorScenarioCondition =
  | {
      readonly kind: "compare";
      readonly left: SimulatorScenarioOperand;
      readonly operator: "eq" | "ne" | "lt" | "lte" | "gt" | "gte";
      readonly right: SimulatorScenarioOperand;
      readonly tolerance?: number;
    }
  | { readonly kind: "all"; readonly conditions: readonly SimulatorScenarioCondition[] }
  | { readonly kind: "any"; readonly conditions: readonly SimulatorScenarioCondition[] }
  | { readonly kind: "not"; readonly condition: SimulatorScenarioCondition }
  | {
      readonly kind: "unitLogic";
      readonly unit: SimulatorScenarioUnitId;
      readonly expression: string;
    };

export const SimulatorScenarioConditionSchema = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("compare"),
        left: SimulatorScenarioOperandSchema,
        operator: z.enum(["eq", "ne", "lt", "lte", "gt", "gte"]),
        right: SimulatorScenarioOperandSchema,
        tolerance: z.number().finite().nonnegative().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("all"),
        conditions: z.array(SimulatorScenarioConditionSchema).min(1).max(1_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal("any"),
        conditions: z.array(SimulatorScenarioConditionSchema).min(1).max(1_000),
      })
      .strict(),
    z.object({ kind: z.literal("not"), condition: SimulatorScenarioConditionSchema }).strict(),
    z
      .object({
        kind: z.literal("unitLogic"),
        unit: SimulatorScenarioUnitIdSchema,
        expression: LogicBooleanExpressionSchema,
      })
      .strict(),
  ]).refine((condition) => condition.kind !== "compare" || condition.tolerance === undefined ||
    condition.operator === "eq" || condition.operator === "ne", { message: "公差只用于 eq 或 ne" }),
) as z.ZodType<SimulatorScenarioCondition>;

const scenarioCommandBase = {
  teamId: SimulatorScenarioNumberSchema,
  unitIds: z.array(SimulatorScenarioUnitIdSchema).min(1).max(10_000),
  queued: z.boolean().default(false),
  clearExistingOrders: z.boolean().default(false),
};

export const SimulatorScenarioCommandSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...scenarioCommandBase,
      kind: z.literal("move"),
      x: SimulatorScenarioNumberSchema,
      y: SimulatorScenarioNumberSchema,
    })
    .strict(),
  z
    .object({
      ...scenarioCommandBase,
      kind: z.literal("attackMove"),
      x: SimulatorScenarioNumberSchema,
      y: SimulatorScenarioNumberSchema,
    })
    .strict(),
  z
    .object({
      ...scenarioCommandBase,
      kind: z.literal("attack"),
      targetUnitId: SimulatorScenarioUnitIdSchema,
    })
    .strict(),
  z.object({ ...scenarioCommandBase, kind: z.literal("stop") }).strict(),
]);

export type SimulatorScenarioCommand = z.infer<typeof SimulatorScenarioCommandSchema>;

export const SimulatorScenarioQuerySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorScenarioUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    offset: z.number().int().min(0).max(10_000).optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  }).strict(),
  z.object({ kind: z.literal("unitActions"), unitId: SimulatorScenarioUnitIdSchema, actionSection: z.string().trim().regex(/^action_.+/u).optional() }).strict(),
  z.object({ kind: z.literal("unit"), unitId: SimulatorScenarioUnitIdSchema }).strict(),
  z.object({ kind: z.literal("unitRuntime"), unitId: SimulatorScenarioUnitIdSchema }).strict(),
  z.object({ kind: z.literal("projectiles"), ...SimulatorProjectilesPayloadSchema.shape }).strict(),
  z.object({ kind: z.literal("effects"), ...SimulatorEffectsPayloadSchema.shape }).strict(),
  z.object({ kind: z.literal("events"), ...SimulatorEventsFilterSchema.shape, ...scenarioEventScope }).strict(),
]);

export const SimulatorScenarioSpawnSchema = z.object({
  type: z.literal("spawn"),
  unitType: SimulatorSpawnPayloadSchema.shape.unitType,
  teamId: SimulatorScenarioNumberSchema,
  x: SimulatorScenarioNumberSchema,
  y: SimulatorScenarioNumberSchema,
  direction: SimulatorScenarioNumberSchema.default(0),
  alias: ScenarioNameSchema.optional(),
  bind: ScenarioNameSchema.optional(),
}).strict();

export type SimulatorScenarioSpawn = z.infer<typeof SimulatorScenarioSpawnSchema>;

const SimulatorScenarioBindUnitSchema = z.object({
  type: z.literal("bindUnit"),
  alias: ScenarioNameSchema,
  selector: z.object({
    hostAlias: ScenarioNameSchema.optional(),
    slot: z.string().trim().min(1).max(512).optional(),
    unitType: z.string().min(1).max(512).optional(),
    teamId: SimulatorScenarioNumberSchema.optional(),
    tags: z.array(SimulatorScenarioTagSchema).min(1).max(128).optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "单位选择器不能为空")
    .refine(v => (v.hostAlias === undefined) === (v.slot === undefined), "必须同时指定宿主 hostAlias 和挂点 slot"),
}).strict();

const LogicStepSchema = SimulatorLogicTraceSchema.omit({kind:true}).extend({
  type:z.literal("logicTrace"), unitId:SimulatorScenarioUnitIdSchema.optional(), bind:ScenarioNameSchema.optional(),
}).strict();

const RejectionSchema = z.enum([
  "action_already_queued", "action_inactive", "action_cooldown", "action_locked", "action_not_visible", "insufficient_resources", "action_rejected",
  "action_not_queued", "action_not_cancellable", "invalid_build_placement", "invalid_action_target",
]);

export type SimulatorScenarioStep =
  | z.infer<typeof LogicStepSchema>
  | { readonly type: "sequence"; readonly steps: readonly SimulatorScenarioStep[] }
  | SimulatorScenarioSpawn
  | z.infer<typeof SimulatorScenarioBindUnitSchema>
  | {
      readonly type: "command";
      readonly clientId?: string;
      readonly targetTick?: SimulatorScenarioNumber;
      readonly bind?: string;
      readonly command: SimulatorScenarioCommand;
    }
  | {
      readonly type: "mutation";
      readonly mutation: SimulatorScenarioMutation;
      readonly expectRejection?: z.infer<typeof RejectionSchema>;
      readonly bind?: string;
    }
  | { readonly type: "query"; readonly query: z.infer<typeof SimulatorScenarioQuerySchema>; readonly bind: string }
  | { readonly type: "unsafe"; readonly request: SimulatorUnsafePayload; readonly bind?: string }
  | { readonly type: "set"; readonly name: string; readonly value: SimulatorScenarioOperand }
  | {
      readonly type: "if";
      readonly condition: SimulatorScenarioCondition;
      readonly then: readonly SimulatorScenarioStep[];
      readonly else?: readonly SimulatorScenarioStep[];
    }
  | {
      readonly type: "while";
      readonly condition: SimulatorScenarioCondition;
      readonly steps: readonly SimulatorScenarioStep[];
      readonly maxIterations?: number;
      readonly deadlineTick?: number;
    }
  | {
      readonly type: "repeat";
      readonly count: SimulatorScenarioNumber;
      readonly index?: string;
      readonly steps: readonly SimulatorScenarioStep[];
      readonly maxIterations?: number;
      readonly deadlineTick?: number;
    }
  | { readonly type: "wait"; readonly ticks: SimulatorScenarioNumber }
  | {
      readonly type: "waitUntil";
      readonly condition: SimulatorScenarioCondition;
      readonly deadlineTick: number;
    }
  | { readonly type: "assert"; readonly id?: string; readonly condition: SimulatorScenarioCondition; readonly message?: string }
  | { readonly type: "break" };

export const SimulatorScenarioStepSchema = z.lazy(() => {
  const steps = z.array(SimulatorScenarioStepSchema).min(1).max(10_000);
  const boundedLoop = {
    maxIterations: z.number().int().min(1).max(1_000_000).optional(),
    deadlineTick: z.number().int().nonnegative().max(2_147_483_647).optional(),
  };
  return z.union([
    z.object({ type: z.literal("sequence"), steps }).strict(),
    SimulatorScenarioSpawnSchema,
    LogicStepSchema,
    SimulatorScenarioBindUnitSchema,
    z
      .object({
        type: z.literal("command"),
        clientId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u).optional(),
        targetTick: SimulatorScenarioNumberSchema.optional(),
        bind: ScenarioNameSchema.optional(),
        command: SimulatorScenarioCommandSchema,
      })
      .strict(),
    z.object({
      type: z.literal("mutation"),
      mutation: SimulatorScenarioMutationSchema,
      expectRejection: RejectionSchema.optional(),
      bind: ScenarioNameSchema.optional(),
    }).strict().refine(v => !v.expectRejection || ["queueAction", "executePositionAction"].includes(v.mutation.kind),
      "expectRejection 仅用于队列或坐标行动"),
    z.object({
      type: z.literal("query"),
      query: SimulatorScenarioQuerySchema,
      bind: ScenarioNameSchema,
    }).strict(),
    z
      .object({
        type: z.literal("unsafe"),
        request: SimulatorUnsafePayloadSchema,
        bind: ScenarioNameSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal("set"), name: ScenarioNameSchema, value: SimulatorScenarioOperandSchema }).strict(),
    z
      .object({
        type: z.literal("if"),
        condition: SimulatorScenarioConditionSchema,
        then: steps,
        else: steps.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("while"),
        condition: SimulatorScenarioConditionSchema,
        steps,
        ...boundedLoop,
      })
      .strict()
      .refine((step) => step.maxIterations !== undefined || step.deadlineTick !== undefined, {
        message: "while 必须声明 maxIterations 或 deadlineTick",
      }),
    z
      .object({
        type: z.literal("repeat"),
        count: SimulatorScenarioNumberSchema,
        index: ScenarioNameSchema.optional(),
        steps,
        ...boundedLoop,
      })
      .strict()
      .refine((step) => step.maxIterations !== undefined || step.deadlineTick !== undefined, {
        message: "repeat 必须声明 maxIterations 或 deadlineTick",
      }),
    z.object({ type: z.literal("wait"), ticks: SimulatorScenarioNumberSchema }).strict(),
    z
      .object({
        type: z.literal("waitUntil"),
        condition: SimulatorScenarioConditionSchema,
        deadlineTick: z.number().int().nonnegative().max(2_147_483_647),
      })
      .strict(),
    z
      .object({
        type: z.literal("assert"),
        id: ScenarioNameSchema.optional(),
        condition: SimulatorScenarioConditionSchema,
        message: z.string().min(1).max(4096).optional(),
      })
      .strict(),
    z.object({ type: z.literal("break") }).strict(),
  ]);
}) as z.ZodType<SimulatorScenarioStep>;

// 片段仅作为文件加载语法。执行、证据及离线复核均使用原有步骤。
export const SimulatorScenarioIncludeSchema = z.object({
  type: z.literal("include"),
  path: RelativePathSchema.refine(path => !path.includes(":") && /\.rwfrag\.json$/iu.test(path), "片段应为相对路径 *.rwfrag.json"),
  params: z.record(ScenarioNameSchema, JsonPrimitiveSchema).default({}),
}).strict();

export const SimulatorScenarioFragmentSchema = z.object({
  steps: z.array(z.unknown()).min(1).max(10_000),
}).strict();

const StepSourceSchema = z.object({
  path: RelativePathSchema,
  step: z.number().int().min(0).max(9_999),
  fragment: z.number().int().min(0).max(1_023).nullable(),
}).strict();

export const SimulatorScenarioSchema = z
  .object({
    schemaVersion: z.literal(SIMULATOR_SCENARIO_VERSION),
    name: z.string().min(1).max(256),
    group: z.string().trim().min(1).max(128).optional(),
    coverage: z.object({
      paths: z.array(RelativePathSchema).optional(), units: z.array(z.string().min(1)).optional(),
      tags: z.array(z.string().min(1)).optional(), resources: z.array(z.string().min(1)).optional(),
    }).strict().optional(),
    supersedes: z.array(Sha256Schema).min(1).max(64).optional(),
    map: RelativePathSchema.optional(),
    noNukes: z.boolean().optional(),
    aiDifficulty: SimulatorAiDifficultySchema.optional(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    clientId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u).default("scenario"),
    variables: z.record(ScenarioNameSchema, SimulatorScenarioVariableSchema).default({}),
    aliases: z.record(ScenarioNameSchema, z.string().regex(/^\d+$/u)).default({}),
    limits: z
      .object({
        maxSteps: z.number().int().min(1).max(10_000_000).default(100_000),
        maxCommandsPerTick: z.number().int().min(1).max(100_000).default(1_000),
      })
      .strict()
      .default({}),
    steps: z.array(SimulatorScenarioStepSchema).min(1).max(10_000),
    stepSources: z.array(StepSourceSchema).max(10_000).optional(),
    fragments: z.array(z.object({
      path: RelativePathSchema, source: StepSourceSchema, hash: Sha256Schema, paramsHash: Sha256Schema,
    }).strict()).max(1_024).optional(),
  })
  .strict();

export type SimulatorScenarioVariable = z.infer<typeof SimulatorScenarioVariableSchema>;
export type SimulatorScenario = z.infer<typeof SimulatorScenarioSchema>;

/** 仿真运行记录版本；与场景输入版本分开，允许记录契约独立演进。 */
export const SIMULATOR_RUN_RECORD_VERSION = "1.2" as const;

export const SimulatorScenarioRunDependencySchema = z.object({
  id: SimulatorModIdSchema,
  sourceKind: z.enum(["project", "workdir", "archive"]),
  fileCount: z.number().int().nonnegative().optional(),
  skippedArchives: z.array(z.string()).optional(),
  contentHash: Sha256Schema,
  sourcePath: z.string().min(1).max(32_767),
}).strict();

export const SimulatorScenarioRunToolkitSchema = z.object({
  /** 没有发布构建哈希时，source 仍明确记录运行工具的来源。 */
  source: z.string().min(1).max(512),
  buildHash: Sha256Schema.nullable(),
}).strict();

export const SimulatorScenarioRunPlanSchema = z.object({
  planId: z.string().min(1).max(256),
  planHash: Sha256Schema,
  baseProjectHash: Sha256Schema,
  transactionId: z.string().min(1).optional(),
  afterProjectHash: Sha256Schema.optional(),
}).strict();

export const SimulatorScenarioRunEvidenceSchema = z.object({
  opening: SimulatorSessionRegistrationSchema.shape.opening,
  intervention: z.enum(["observation", "directed", "debugTrigger"]).optional(),
  sessionId: z.string().optional(),
  projectId: SimulatorModIdSchema.optional(),
  map: z.string().optional(),
  seed: z.number().optional(),
  protocolVersion: z.string().optional(),
  engineBuildHash: Sha256Schema.optional(),
  gameVersion: z.string().optional(),
  projectHash: Sha256Schema.optional(),
  dependencyHash: Sha256Schema.optional(),
  initialStateHash: Sha256Schema.optional(),
  engineVersion: z.string().optional(),
  engineSource: z.string().optional(),
  noNukes: z.boolean().optional(),
  aiDifficulty: z.number().optional(),
  requestedMap: z.string().optional(),
  requestedSeed: z.number().optional(),
  inputVerification: z.enum(["host-isolated", "refreshed", "mismatch"]).optional(),
  sources: z.array(SimulatorScenarioRunDependencySchema.omit({ sourcePath: true })).optional(),
  scenarioName: z.string().min(1).max(256),
  scenarioHash: Sha256Schema,
  startTick: z.number().int().nonnegative().nullable(),
  endTick: z.number().int().nonnegative().nullable(),
  stateHash: Sha256Schema.nullable(),
  unsafeDev: z.boolean().nullable(),
  tainted: z.boolean().nullable(),
  consistencyProofAvailable: z.boolean().nullable(),
  stepsExecuted: z.number().int().nonnegative(),
  commandsScheduled: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  checkpointCount: z.number().int().nonnegative(),
  initialCheckpoint: JsonValueSchema.nullable(),
  finalCheckpoint: JsonValueSchema.nullable(),
  variableCount: z.number().int().nonnegative(),
  aliasCount: z.number().int().nonnegative(),
  bindingCount: z.number().int().nonnegative(),
  observedOnlyBindings: z.array(z.string()).optional(),
  assertions: z.array(JsonValueSchema),
  expectedRejectionCount: z.number().int().nonnegative().optional(),
  eventMetrics: JsonValueSchema.optional(),
}).strict();

const SimulatorScenarioRunErrorSchema = z.object({
  code: z.string().min(1).max(256),
  message: z.string().min(1),
  stack: z.string().nullable(),
  details: JsonValueSchema.nullable(),
}).strict();

/** 可脱离原场景文件审计的仿真运行产物。 */
export const SimulatorScenarioRunRecordSchema = z.object({
  schemaVersion: z.literal(SIMULATOR_RUN_RECORD_VERSION),
  status: z.enum(["success", "failed"]),
  phase: z.enum(["startup", "run", "stop", "evidence", "record"]).nullable().optional(),
  stop: z.object({
    sent: z.boolean(), acknowledged: z.boolean(), exited: z.boolean(), exitCode: z.number().int().nullable(),
    errors: z.array(SimulatorScenarioRunErrorSchema),
  }).strict().nullable().optional(),
  previousRun: z.string().optional(),
  engineTickMetrics: SimulatorTickMetricsResultSchema.optional(),
  timingMs: z.record(z.number().finite().nonnegative()).optional(),
  pinned: z.boolean(),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
  project: z.object({
    id: SimulatorModIdSchema,
    hash: Sha256Schema,
  }).strict(),
  toolkit: SimulatorScenarioRunToolkitSchema,
  dependencies: z.array(SimulatorScenarioRunDependencySchema).max(1_000),
  plan: SimulatorScenarioRunPlanSchema.nullable(),
  scenario: z.object({
    path: z.string().min(1).max(32_767),
    name: z.string().min(1).max(256),
    hash: Sha256Schema,
    content: SimulatorScenarioSchema,
  }).strict(),
  map: RelativePathSchema,
  requestedMap: RelativePathSchema.optional(),
  noNukes: z.boolean().optional(),
  aiDifficulty: z.number().int().optional(),
  requestedNoNukes: z.boolean().optional(),
  requestedAiDifficulty: SimulatorAiDifficultySchema.optional(),
  seed: z.number().int().min(-2_147_483_648).max(2_147_483_647),
  engine: z.object({
    protocolVersion: z.string().min(1).max(64),
    schemaHash: Sha256Schema,
    engineBuildHash: Sha256Schema,
    gameVersion: z.string().min(1).max(64),
    version: z.string().min(1).max(64).optional(),
    source: z.enum(["classpath", "jpackage"]).optional(),
  }).strict().nullable(),
  startupLogPath: z.string().min(1).max(32_767).nullable(),
  recordingDirectory: z.string().min(1).max(32_767),
  evidencePath: z.string().min(1).max(32_767).nullable().optional(),
  result: JsonValueSchema.nullable(),
  evidence: SimulatorScenarioRunEvidenceSchema.nullable(),
  evidenceError: SimulatorScenarioRunErrorSchema.optional(),
  error: SimulatorScenarioRunErrorSchema.nullable(),
}).strict();

export const SimulatorScenarioLoadFailureRecordSchema = z.object({
  schemaVersion: z.literal(SIMULATOR_RUN_RECORD_VERSION),
  status: z.literal("failed"),
  phase: z.literal("load"),
  pinned: z.boolean(),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
  project: SimulatorScenarioRunRecordSchema.shape.project,
  toolkit: SimulatorScenarioRunToolkitSchema,
  previousRun: z.string().optional(),
  plan: SimulatorScenarioRunPlanSchema.nullable().optional(),
  scenario: z.object({ path: z.string().min(1).max(32_767) }).strict(),
  error: SimulatorScenarioRunErrorSchema,
}).strict();

export const SimulatorRunProjectionSchema = z.object({
  group: z.string().optional(), supersedes: z.array(Sha256Schema).optional(),
  expectedRejectionCount: z.number().int().nonnegative(), failureCode: z.string().optional(),
  stepPath: z.string().optional(),
  scenarioId: Sha256Schema, projectId: SimulatorModIdSchema, scenario: z.string(), scenarioHash: Sha256Schema.nullable(),
  name: z.string().nullable(), previousRun: z.string().nullable(), phase: z.string().nullable(),
  assertionCount: z.number().int().nonnegative(), engineBuildHash: Sha256Schema.nullable(), toolkitBuildHash: Sha256Schema.nullable(),
  requestedNoNukes: z.boolean().nullable(), requestedAiDifficulty: SimulatorAiDifficultySchema.nullable(),
  projectHash: Sha256Schema.nullable(), recordedProjectHash: Sha256Schema, hashConflict: z.boolean(),
  plan: SimulatorScenarioRunPlanSchema.nullable(),
  room: z.object({ map: z.string(), seed: z.number(), noNukes: z.boolean().nullable(), aiDifficulty: z.number().nullable() }).nullable(),
}).strict();
export type SimulatorRunProjection = z.infer<typeof SimulatorRunProjectionSchema>;
export type SimulatorScenarioRunDependency = z.infer<typeof SimulatorScenarioRunDependencySchema>;
export type SimulatorScenarioRunToolkit = z.infer<typeof SimulatorScenarioRunToolkitSchema>;
export type SimulatorScenarioRunPlan = z.infer<typeof SimulatorScenarioRunPlanSchema>;
export type SimulatorScenarioRunEvidence = z.infer<typeof SimulatorScenarioRunEvidenceSchema>;
export type SimulatorScenarioRunRecord = z.infer<typeof SimulatorScenarioRunRecordSchema>;
