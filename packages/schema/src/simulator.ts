import { z } from "zod";
import {
  JsonValueSchema,
  RelativePathSchema,
  SCHEMA_VERSION,
  SchemaVersionSchema,
  Sha256Schema,
  sha256,
} from "./common.js";
import { SimulatorAiDifficultySchema, SimulatorModIdSchema } from "./project.js";

export const SIMULATOR_PROTOCOL_VERSION = "1.1" as const;
export const SIMULATOR_GAME_VERSION = "1.15" as const;
export const SIMULATOR_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export const SIMULATOR_SCHEMA_DESCRIPTOR =
  "rwmod-simulator-jsonl/1.1;request=id,type,sessionId,payload;response=id,ok,result|error;handshake=token,protocolVersion,schemaHash,engineBuildHash,gameVersion;memory=read|set|setElement|append|clear|shrink;memoryTypes=number|bool|string|unit|number[]|bool[]|unit[];memoryIndex=0..10000;runtime=unitRuntime(unitId);actions=unitActions(price,visible,queueCount)|queueAction(enqueue|cancel,result,resourceChanges);recordId=unit|action|queue|projectile|effect|event,observationOnly,excludedFromStateHash;observations=projectiles|effects(epoch,cursor,limit,filters,items);observationId=epochScoped,excludedFromStateHash;events=cursor?,limit?,recordIds?,eventTypes?,phases?,actorIds?,targetIds?,fromTick?,toTick?;scenarioQuery=memory|unitActions|unitRuntime|projectiles|effects|events;scenarioOperand=boundValue(name,jsonPointer);session=map,seed,roomSettings,projectHash,dependencyHash,initialStateHash,engineVersion,engineSource;projectileLifecycle=sourceUnitId,targetUnitId,name;unsafeBoundary=unchanged";
export const SIMULATOR_SCHEMA_HASH = sha256(SIMULATOR_SCHEMA_DESCRIPTOR);

export const SIMULATOR_RECORD_ID_HELP = {
  excludedFromEngineState: true,
  domains: {
    unit: "unit:<原版对象ID>",
    action: "action:<单位原版对象ID>:<actionId>",
    queue: "queue:<单位原版对象ID>:<actionId>:<队列索引>",
    projectile: "projectile:<epoch>:<原版对象ID>",
    effect: "effect:<epoch>:<Effect槽位>",
    event: "event:<epoch>:<sequence>",
  },
  lookup: {
    unit: { cli: "sim units --record-id <recordId>", mcp: "sim_units.recordIds" },
    action: { cli: "sim unit-actions <unitId>", mcp: "sim_unit_actions.result.actions[].recordId" },
    queue: { cli: "sim unit-runtime <unitId>", mcp: "sim_unit_runtime.result.actionQueue[].recordId" },
    projectile: { cli: "sim projectiles --record-id <recordId>", mcp: "sim_projectiles.recordId" },
    effect: { cli: "sim effects --record-id <recordId>", mcp: "sim_effects.recordId" },
    event: { cli: "sim events --record-id <recordId>", mcp: "sim_events.recordIds" },
  },
} as const;

export const SimulatorSessionIdSchema = z
  .string()
  .regex(/^[a-f0-9]{32}$/u, "sessionId 必须是 128 位小写十六进制字符串");

export const SimulatorSessionTokenSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/u, "会话令牌必须是 256 位小写十六进制字符串");

const SimulatorMessageTypeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u);
const SimulatorRequestIdSchema = z.string().min(1).max(128);

export const SimulatorHandshakePayloadSchema = z
  .object({
    token: SimulatorSessionTokenSchema,
    stepStatus: z.boolean().optional(),
    liveStatus: z.boolean().optional(),
    eventStatus: z.boolean().optional(),
    protocolVersion: z.literal(SIMULATOR_PROTOCOL_VERSION),
    schemaHash: Sha256Schema,
    engineBuildHash: Sha256Schema,
    gameVersion: z.literal(SIMULATOR_GAME_VERSION),
  })
  .strict();

export const SimulatorRequestSchema = z
  .object({
    id: SimulatorRequestIdSchema,
    type: SimulatorMessageTypeSchema,
    sessionId: SimulatorSessionIdSchema,
    payload: JsonValueSchema,
  })
  .strict();

// 事件页会先经过消息封套、再通过事件及增量结构校验。直接遍历 JSON，避免逐标量反复构造联合分支错误。
function validWireValue(value: unknown, depth: number): boolean {
  if (depth > 256) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value !== "object") return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (const item of value) if (!validWireValue(item, depth + 1)) return false;
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (!validWireValue((value as Record<string, unknown>)[key], depth + 1)) return false;
  }
  return true;
}
const WireValue = z.custom<import("./common.js").JsonValue>(value => validWireValue(value, 0), "无效或过深的仿真 JSON");

export const SimulatorResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      id: SimulatorRequestIdSchema,
      ok: z.literal(true),
      result: WireValue,
    })
    .strict(),
  z
    .object({
      id: SimulatorRequestIdSchema,
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
          message: z.string().min(1).max(4096),
          details: JsonValueSchema.optional(),
        })
        .strict(),
    })
    .strict(),
]);

export const SimulatorRecordIdSchema = z.string().min(3).max(2_048).regex(
  /^(?:unit:\d+|action:\d+:.+|queue:\d+:.+:\d+|projectile:\d+:\d+|effect:\d+:\d+|event:\d+:\d+)$/u,
  "recordId 必须包含受支持的实体域前缀",
);

export const SimulatorUnitReferenceSchema = z
  .object({
    id: z.string().regex(/^\d+$/u),
    recordId: SimulatorRecordIdSchema,
    type: z.string().min(1).max(512),
    teamId: z.number().int(),
  })
  .strict();

export const SimulatorEventSchema = z
  .object({
    sequence: z.number().int().positive(),
    recordId: SimulatorRecordIdSchema,
    epoch: z.number().int().nonnegative(),
    tick: z.number().int().nonnegative(),
    phase: z.enum([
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
    ]),
    eventType: z.string().min(1).max(256),
    rootCauseId: z.string().min(1).max(256).nullable(),
    parentCauseId: z.string().min(1).max(256).nullable(),
    commandId: z.string().min(1).max(256).nullable(),
    actor: SimulatorUnitReferenceSchema.nullable(),
    target: SimulatorUnitReferenceSchema.nullable(),
    source: z
      .object({
        kind: z.enum(["engine", "mod"]),
        projectId: SimulatorModIdSchema.optional(),
        path: z.string().min(1).max(4096).optional(),
        section: z.string().min(1).max(512).optional(),
        key: z.string().min(1).max(512).optional(),
        action: z.string().min(1).max(512).optional(),
      })
      .strict(),
    payload: WireValue,
  })
  .strict();

export const SimulatorEventPageSchema = z
  .object({
    cursor: z.number().int().nonnegative(),
    nextCursor: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    retainedBytes: z.number().int().nonnegative(),
    items: z.array(SimulatorEventSchema),
    availableCursor: z.number().int().nonnegative().optional(),
    status: z.object({
      epoch: z.number().int().nonnegative(),
      tick: z.number().int().nonnegative(),
      stepRemaining: z.number().int().nonnegative(),
      stateHash: Sha256Schema,
      eventBackpressured: z.boolean(),
      failed: z.boolean(),
      paused: z.boolean(),
    }).strict().optional(),
  })
  .strict();

export const SimulatorStateHashesSchema = z
  .object({
    overall: Sha256Schema,
    engine: Sha256Schema,
    teams: Sha256Schema,
    units: Sha256Schema,
    projectiles: Sha256Schema,
    ai: Sha256Schema,
    paths: Sha256Schema,
    tasks: Sha256Schema,
    commands: Sha256Schema,
    rng: Sha256Schema,
    modRuntime: Sha256Schema,
  })
  .strict();

export const SimulatorNativeChecksumSchema = z
  .object({
    total: z.string().regex(/^-?\d+$/u),
    fields: z
      .array(z.object({
        label: z.string().min(1).max(256),
        value: z.string().regex(/^-?\d+$/u),
      }).strict())
      .min(1)
      .max(256),
  })
  .strict();

export type SimulatorNativeChecksum = z.infer<typeof SimulatorNativeChecksumSchema>;

export const SimulatorStatusSchema = z
  .object({
    mode: z.literal("gui").optional(),
    requestedSpeed: z.number().finite().optional(),
    gameSpeed: z.number().finite().optional(),
    gameTimeMillis: z.number().int().optional(),
    liveGuards: z.boolean().optional(),
    renderedTick: z.number().int().nonnegative().optional(),
    stepRemaining: z.number().int().nonnegative().optional(),
    acceptedTick: z.number().int().nonnegative().optional(),
    targetTick: z.number().int().nonnegative().optional(),
    completed: z.boolean().optional(),
    tick: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647),
    unitCount: z.number().int().nonnegative(),
    customUnitTypeCount: z.number().int().nonnegative(),
    aiDifficulty: z.number().int(),
    noNukes: z.boolean().optional(),
    map: RelativePathSchema.optional(),
    mods: z.array(SimulatorModIdSchema).max(256),
    paused: z.boolean(),
    running: z.boolean(),
    eventBackpressured: z.boolean(),
    traceRetainedBytes: z.number().int().nonnegative().optional(),
    recording: z.boolean(),
    recordingDirectory: z.string().min(1).max(32_767).optional(),
    failed: z.boolean(),
    unsafeDev: z.boolean(),
    tainted: z.boolean(),
    consistencyProofAvailable: z.boolean(),
    errorCode: z.string().min(1).max(256).optional(),
    errorMessage: z.string().min(1).max(4096).optional(),
    stateHash: Sha256Schema,
    stateHashes: SimulatorStateHashesSchema,
    nativeChecksum: SimulatorNativeChecksumSchema,
    deltaBits: z.string().regex(/^[a-f0-9]+$/u).optional(),
  })
  .strict();

export const SimulatorTickMetricsPayloadSchema = z.object({ action: z.enum(["start", "read", "stop"]) }).strict();
const AudioTick = z.number().int().min(0).max(2_147_483_647);
export const SimulatorAudioPayloadSchema = z.object({
  action: z.enum(["start", "stop", "status", "read", "export"]),
  fromTick: AudioTick.optional(), toTick: AudioTick.optional(),
  limit: z.number().int().min(1).max(512).optional(),
}).strict().refine(v => v.fromTick === undefined || v.toTick === undefined || v.fromTick <= v.toTick,
  { message: "fromTick 不能大于 toTick" });

export const SimulatorAudioResultSchema = z.object({
  backend: z.string().min(1), sessionMixCapture: z.literal(false),
  epoch: AudioTick, tick: AudioTick, enabled: z.boolean(), truncated: z.boolean(),
  events: z.array(z.object({
    id: z.number().int().nonnegative(), tick: AudioTick,
    source: z.object({ kind: z.string(), section: z.string().optional(), key: z.string().optional() }).passthrough(),
    payload: z.object({
      outcome: z.enum(["submitted", "suppressed", "unobservable", "pending"]),
      reason: z.string().optional(), sound: z.string().optional(),
    }).passthrough(),
  }).passthrough()).max(512).optional(),
  clip: z.object({
    kind: z.literal("eventReconstruction"), sampleRate: z.literal(48_000), channels: z.literal(2),
    startSample: z.number().int().nonnegative(), endSampleExclusive: z.number().int().positive(),
    firstTick: AudioTick, lastTick: AudioTick, peak: z.number().finite().nonnegative(), silent: z.boolean(),
    clippedSamples: z.number().int().nonnegative(), overlaps: z.number().int().nonnegative(), truncated: z.boolean(),
  }).passthrough().optional(),
  wavBase64: z.string().min(1).max(2_560_060).base64().optional(),
  unavailableReason: z.string().min(1).optional(),
}).passthrough();
export const SimulatorTickMetricsResultSchema = z.object({
  enabled: z.boolean(),
  tickCount: z.number().int().nonnegative(),
  startTick: z.number().int().nonnegative(),
  endTick: z.number().int().nonnegative(),
  startEpoch: z.number().int().nonnegative(),
  endEpoch: z.number().int().nonnegative(),
  updateWallNanos: z.number().int().nonnegative(),
  updateCpuNanos: z.number().int().nonnegative().nullable(),
  maxUpdateWallNanos: z.number().int().nonnegative(),
}).strict();

export const SimulatorStateSchema = z
  .object({
    tick: z.number().int().nonnegative(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647),
    gameTimeMillis: z.number().int().nonnegative(),
    aiFrozen: z.boolean().optional(),
    teams: z.array(JsonValueSchema),
    units: z.array(JsonValueSchema),
    projectiles: z.array(JsonValueSchema),
    ai: z.array(JsonValueSchema),
    paths: z.array(JsonValueSchema),
    tasks: z.array(JsonValueSchema),
    commands: z.array(JsonValueSchema),
    rng: JsonValueSchema,
    modRuntime: z.array(JsonValueSchema),
    nativeChecksum: SimulatorNativeChecksumSchema,
    hashes: SimulatorStateHashesSchema,
  })
  .strict();

export const SimulatorStateChangeSchema = z
  .object({
    path: z.string().startsWith("/").max(4_096),
    before: WireValue,
    after: WireValue,
  })
  .strict();

export const SimulatorStateDeltaPayloadSchema = z
  .object({
    fromHash: Sha256Schema,
    toHash: Sha256Schema,
    hashes: SimulatorStateHashesSchema,
    nativeChecksum: SimulatorNativeChecksumSchema,
    changedCount: z.number().int().nonnegative(),
    changes: z.array(SimulatorStateChangeSchema),
  })
  .strict()
  .refine((value) => value.changedCount === value.changes.length, {
    message: "changedCount 必须等于 changes 数量",
    path: ["changedCount"],
  })
  .refine((value) => value.toHash === value.hashes.overall, {
    message: "toHash 必须等于 hashes.overall",
    path: ["toHash"],
  });

const SimulatorCommandUnitIdsSchema = z.array(z.string().regex(/^\d+$/u)).min(1).max(10_000);
const simulatorCommandBase = {
  teamId: z.number().int().nonnegative(),
  unitIds: SimulatorCommandUnitIdsSchema,
  queued: z.boolean().default(false),
  clearExistingOrders: z.boolean().default(false),
};

export const SimulatorEngineCommandSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...simulatorCommandBase,
      kind: z.literal("move"),
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .strict(),
  z
    .object({
      ...simulatorCommandBase,
      kind: z.literal("attackMove"),
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .strict(),
  z
    .object({
      ...simulatorCommandBase,
      kind: z.literal("attack"),
      targetUnitId: z.string().regex(/^\d+$/u),
    })
    .strict(),
  z
    .object({
      ...simulatorCommandBase,
      kind: z.literal("stop"),
    })
    .strict(),
]);

export const SimulatorCommandPayloadSchema = z
  .object({
    clientId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
    clientSequence: z.number().int().nonnegative(),
    targetTick: z.number().int().nonnegative().max(2_147_483_647),
    command: SimulatorEngineCommandSchema,
  })
  .strict();

export const SimulatorCommandResultSchema = z
  .object({
    commandId: z.string().min(3).max(256),
    clientId: z.string().min(1).max(128),
    clientSequence: z.number().int().nonnegative(),
    requestedTick: z.number().int().nonnegative(),
    effectiveTick: z.number().int().nonnegative(),
    late: z.boolean(),
  })
  .strict();

export const SimulatorControlPayloadSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("fastForward"), speed: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(10)]) }).strict(),
  z.object({ action: z.literal("restoreSpeed") }).strict(),
  z.object({ action: z.literal("pause") }).strict(),
  z.object({ action: z.literal("resume") }).strict(),
  z.object({ action: z.literal("step"), count: z.number().int().min(1).max(1_000_000).default(1) }).strict(),
  z.object({ action: z.literal("stop") }).strict(),
]);

export const SimulatorQueryPayloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("logicBoolean"),
      unitId: z.string().regex(/^\d+$/u),
      expression: z.string().min(1).max(4096),
    })
    .strict(),
]);

export const SimulatorQueryResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("logicBoolean"),
      unitId: z.string().regex(/^\d+$/u),
      value: z.boolean(),
    })
    .strict(),
]);

export const SimulatorSpawnPayloadSchema = z
  .object({
    unitType: z.string().min(1).max(512),
    teamId: z.number().int().nonnegative(),
    x: z.number().finite(),
    y: z.number().finite(),
    direction: z.number().finite().default(0),
  })
  .strict();

export const SimulatorUnitPayloadSchema = z
  .object({ unitId: z.string().regex(/^\d+$/u) })
  .strict();

const pageOffset = z.number().int().min(0).max(2_147_483_647).optional();
export const SimulatorActionsPayloadSchema = SimulatorUnitPayloadSchema.extend({
  offset: pageOffset,
  limit: z.number().int().min(1).max(10_000).optional(),
});

const coordinate = z.number().int().min(0).max(65535);
export const SimulatorGuiPayloadSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("screenshot") }).strict(),
  z.object({ action: z.literal("click"), x: coordinate, y: coordinate }).strict(),
  z.object({ action: z.literal("scroll"), x: coordinate, y: coordinate,
    steps: z.number().int().min(-30).max(30).refine(n => n !== 0) }).strict(),
]);

const frameSize = { width: z.number().int().positive(), height: z.number().int().positive() };
export const SimulatorGuiResultSchema = z.union([
  z.object({ ...frameSize, action: z.literal("screenshot"), frame: z.object({
    camera: z.object({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive().finite() }).strict().optional(),
    number: z.number().int().positive(), tick: z.number().int().nonnegative(), paused: z.boolean(),
    selectedUnitIds: z.array(z.string().regex(/^\d+$/u)),
  }).strict().optional(), png: z.string().max(8 * 1024 * 1024).startsWith("iVBORw0KGgo") }).strict(),
  z.object({ ...frameSize, action: z.enum(["click", "scroll"]) }).strict(),
]);

const SimulatorUnitIdSchema = z.string().regex(/^\d+$/u);
export const SimulatorLiveSelectorSchema = z.object({
  unitId: SimulatorUnitIdSchema.optional(),
  unitType: z.string().trim().min(1).max(512).optional(),
  teamId: z.number().int().min(-1).max(99).optional(),
  tags: z.array(z.string().trim().min(1).max(128)).min(1).max(128).optional(),
  hostId: SimulatorUnitIdSchema.optional(),
  slot: z.string().trim().min(1).max(512).optional(),
}).strict().refine(v => Object.values(v).some(x => x !== undefined), "请提供单位 ID 或筛选条件")
  .refine(v => (v.hostId === undefined) === (v.slot === undefined), "宿主和槽位必须一起提供");
export type SimulatorLiveSelector = z.infer<typeof SimulatorLiveSelectorSchema>;

export const SimulatorUnitsPayloadSchema = z
  .object({
    unitIds: z.array(z.string().regex(/^\d+$/u)).max(1_000).optional(),
    recordIds: z.array(SimulatorRecordIdSchema).max(1_000).optional(),
    names: z.array(z.string().trim().min(1).max(512)).max(1_000).optional(),
    types: z.array(z.string().trim().min(1).max(512)).max(1_000).optional(),
    tags: z.array(z.string().trim().min(1).max(128)).max(1_000).optional(),
    teamIds: z.array(z.number().int().min(-1).max(99)).max(100).optional(),
    alive: z.boolean().optional(),
    selected: z.boolean().optional(),
    custom: z.boolean().optional(),
    offset: pageOffset,
    limit: z.number().int().min(1).max(10_000).default(100),
  })
  .strict();

export const SimulatorUnitPropertySchema = z.enum([
  "x",
  "y",
  "z",
  "direction",
  "health",
  "maxHealth",
  "armor",
  "shield",
  "maxShield",
  "energy",
  "maxEnergy",
  "buildProgress",
  "experience",
  "moveSpeed",
  "maxTurnSpeed",
  "attackRange",
  "shootDamageMultiplier",
]);
export const SimulatorResourceOperationSchema = z.enum(["read", "add", "subtract", "set"]);
export const SimulatorMemoryOperationSchema = z.enum([
  "read",
  "set",
  "setElement",
  "append",
  "clear",
  "shrink",
]);
export const SimulatorMemoryScalarValueSchema = z.union([
  z.number().finite(),
  z.boolean(),
  z.string().max(4096),
  SimulatorUnitIdSchema,
  z.null(),
]);
export const SimulatorMemoryValueSchema = z.union([
  SimulatorMemoryScalarValueSchema,
  z.array(z.number().finite()).max(10_001),
  z.array(z.boolean()).max(10_001),
  z.array(z.union([SimulatorUnitIdSchema, z.null()])).max(10_001),
]);
export const SimulatorMemoryValueTypeSchema = z.enum([
  "number",
  "bool",
  "string",
  "unit",
  "number[]",
  "bool[]",
  "unit[]",
]);
export const SimulatorPageOffsetSchema = z.number().int().min(0).max(10_000).default(0);
export const SimulatorPageLimitSchema = z.number().int().min(1).max(1_000).default(100);
export const SimulatorTagOperationSchema = z.enum(["add", "remove", "set"]);
const SimulatorTagNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes(",") && !/[\r\n]/u.test(value), "标签名不能包含逗号或换行");

const SimulatorResourceMutationPayloadSchema = z.discriminatedUnion("operation", [
  z.object({
    kind: z.literal("resource"),
    unitId: SimulatorUnitIdSchema,
    resourceName: z.string().trim().min(1).max(512),
    operation: z.literal("read"),
  }).strict(),
  z.object({
    kind: z.literal("resource"),
    unitId: SimulatorUnitIdSchema,
    resourceName: z.string().trim().min(1).max(512),
    operation: z.enum(["add", "subtract", "set"]),
    value: z.number().finite().nonnegative(),
  }).strict(),
]);

const SimulatorMemoryMutationPayloadSchema = z.discriminatedUnion("operation", [
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("read"),
    offset: SimulatorPageOffsetSchema.optional(),
    limit: SimulatorPageLimitSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("set"),
    value: SimulatorMemoryValueSchema,
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("setElement"),
    index: z.number().int().min(0).max(10_000),
    value: SimulatorMemoryScalarValueSchema,
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("append"),
    value: SimulatorMemoryScalarValueSchema,
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("clear"),
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().trim().min(1).max(512),
    operation: z.literal("shrink"),
  }).strict(),
]);

const QueueActionSchema = z.object({
    kind: z.literal("queueAction"),
    unitId: SimulatorUnitIdSchema,
    actionId: z.string().trim().min(1).max(512),
    operation: z.enum(["enqueue", "cancel"]).default("enqueue"),
  }).strict();
const expectedEpoch = z.number().int().nonnegative();
export const GuardedStepSchema = z.object({
  action: z.literal("step"), count: z.number().int().min(1).max(1000000), expectedEpoch, expectedTick: expectedEpoch,
}).strict();
export const GuardedQueueSchema = QueueActionSchema.extend({
  expectedEpoch, expectedTick: expectedEpoch.optional(),
  expectedActionSection: z.string().min(1).max(512).optional(),
  expectedType: z.string().min(1).max(512).optional(), expectedTeamId: z.number().int().min(-1).max(99).optional(),
  expectedTags: z.array(z.string().min(1).max(128)).max(128).optional(),
  hostId: SimulatorUnitIdSchema.optional(), slot: z.string().min(1).max(512).optional(),
}).strict();

export const SimulatorMutationPayloadSchema = z.union([
  z.object({ kind: z.literal("completeAction"), unitId: SimulatorUnitIdSchema }).strict(),
  QueueActionSchema,
  z.object({ kind: z.literal("selectUnit"), unitId: SimulatorUnitIdSchema }).strict(),
  z.object({ kind: z.literal("centerCameraOnUnit"), unitId: SimulatorUnitIdSchema }).strict(),
  z.object({
    kind: z.literal("executePositionAction"),
    unitId: SimulatorUnitIdSchema,
    targetKind: z.enum(["action", "build"]),
    target: z.string().trim().min(1).max(512),
    x: z.number().finite(),
    y: z.number().finite(),
  }).strict(),
  z.object({
    kind: z.literal("killUnits"),
    unitIds: z.array(SimulatorUnitIdSchema).min(1).max(10_000)
      .refine((values) => new Set(values).size === values.length, "unitIds 不能重复"),
  }).strict(),
  z.object({
    kind: z.literal("setUnitProperty"),
    unitId: SimulatorUnitIdSchema,
    property: SimulatorUnitPropertySchema,
    value: z.number().finite(),
  }).strict(),
  z.object({
    kind: z.literal("triggerAction"),
    unitId: SimulatorUnitIdSchema,
    actionName: z.string().trim().min(1).max(512),
    mode: z.enum(["direct", "conditional"]).optional(),
  }).strict(),
  SimulatorResourceMutationPayloadSchema,
  SimulatorMemoryMutationPayloadSchema,
  z.object({
    kind: z.literal("teamTag"),
    teamId: z.number().int().min(0).max(99),
    operation: SimulatorTagOperationSchema,
    tag: SimulatorTagNameSchema,
  }).strict(),
  z.object({
    kind: z.literal("unitTag"),
    unitId: SimulatorUnitIdSchema,
    operation: SimulatorTagOperationSchema,
    tag: SimulatorTagNameSchema,
  }).strict(),
  z.object({ kind: z.literal("freezeAi"), frozen: z.boolean() }).strict(),
]);

export const SimulatorMutationResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("completeAction"),
    unitId: SimulatorUnitIdSchema,
    completed: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("queueAction"),
    unitId: SimulatorUnitIdSchema,
    actionId: z.string().min(1).max(512),
    operation: z.enum(["enqueue", "cancel"]),
    accepted: z.boolean(),
    queued: z.boolean(),
    queueItemId: SimulatorRecordIdSchema.nullable(),
    queueCountBefore: z.number().int().nonnegative(),
    queueCountAfter: z.number().int().nonnegative(),
    resourceChanges: z.array(z.object({
      resourceName: z.string().min(1).max(512),
      before: z.number().finite(),
      after: z.number().finite(),
      delta: z.number().finite(),
    }).strict()).max(1_024),
    failureReason: z.string().min(1).max(256).nullable(),
  }).strict(),
  z.object({
    kind: z.literal("selectUnit"),
    unitId: SimulatorUnitIdSchema,
    selected: z.literal(true),
    selectedUnitCount: z.literal(1),
  }).strict(),
  z.object({
    kind: z.literal("centerCameraOnUnit"),
    unitId: SimulatorUnitIdSchema,
    x: z.number().finite(),
    y: z.number().finite(),
    clamped: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("executePositionAction"),
    unitId: SimulatorUnitIdSchema,
    targetKind: z.enum(["action", "build"]),
    target: z.string().min(1).max(512),
    actionId: z.string().min(1).max(512),
    x: z.number().finite(),
    y: z.number().finite(),
    executed: z.literal(true),
  }).strict(),
  z.object({
    kind: z.literal("killUnits"),
    unitIds: z.array(SimulatorUnitIdSchema).max(10_000),
    killedCount: z.number().int().nonnegative().max(10_000),
  }).strict(),
  z.object({
    kind: z.literal("setUnitProperty"),
    unitId: SimulatorUnitIdSchema,
    property: SimulatorUnitPropertySchema,
    value: z.number().finite(),
  }).strict(),
  z.object({
    kind: z.literal("triggerAction"),
    unitId: SimulatorUnitIdSchema,
    actionName: z.string().min(1).max(512),
    triggered: z.boolean(),
    mode: z.enum(["direct", "conditional"]).optional(),
    hasCondition: z.boolean().optional(),
    bypassed: z.array(z.string()).optional(),
  }).strict(),
  z.object({
    kind: z.literal("resource"),
    unitId: SimulatorUnitIdSchema,
    resourceName: z.string().min(1).max(512),
    operation: SimulatorResourceOperationSchema,
    value: z.number().finite(),
  }).strict(),
  z.object({
    kind: z.literal("memory"),
    unitId: SimulatorUnitIdSchema,
    memoryName: z.string().min(1).max(512),
    operation: SimulatorMemoryOperationSchema,
    valueType: SimulatorMemoryValueTypeSchema,
    value: SimulatorMemoryValueSchema,
    offset: z.number().int().min(0).max(10_000).optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
    total: z.number().int().min(0).max(10_001).optional(),
    hasMore: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("teamTag"),
    teamId: z.number().int().min(0).max(99),
    operation: SimulatorTagOperationSchema,
    tag: SimulatorTagNameSchema,
    tags: z.array(z.string().max(128)).max(1_024),
  }).strict(),
  z.object({
    kind: z.literal("unitTag"),
    unitId: SimulatorUnitIdSchema,
    operation: SimulatorTagOperationSchema,
    tag: SimulatorTagNameSchema,
    tags: z.array(z.string().max(128)).max(1_024),
  }).strict(),
  z.object({
    kind: z.literal("freezeAi"),
    frozen: z.boolean(),
    aiTeamCount: z.number().int().nonnegative().max(100),
  }).strict(),
]);

export const SimulatorUnitDetailsSchema = z
  .object({
    unitId: z.string().regex(/^\d+$/u),
    recordId: SimulatorRecordIdSchema,
    unitType: z.string().min(1).max(512),
    unitName: z.string().min(1).max(512),
    teamId: z.number().int(),
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    direction: z.number().finite(),
    health: z.number().finite(),
    maxHealth: z.number().finite(),
    armor: z.number().finite(),
    shield: z.number().finite(),
    maxShield: z.number().finite(),
    energy: z.number().finite(),
    maxEnergy: z.number().finite(),
    buildProgress: z.number().finite(),
    experience: z.number().int(),
    tags: z.array(z.string().max(128)).max(1_024),
    radius: z.number().finite(),
    custom: z.boolean(),
    selected: z.boolean(),
    alive: z.boolean(),
    moveSpeed: z.number().finite().nullable(),
    maxTurnSpeed: z.number().finite().nullable(),
    attackRange: z.number().finite().nullable(),
    damage: z.number().finite().nullable(),
    directDamage: z.number().finite().nullable(),
    areaDamage: z.number().finite().nullable(),
    dead: z.boolean(),
    destroyed: z.boolean(),
    active: z.boolean(),
  })
  .strict();

const SimulatorActionUnitTypeSchema = z.object({
  unitType: z.string().min(1).max(512).nullable(),
  unitName: z.string().min(1).max(512).nullable(),
});

export const SimulatorActionPriceSchema = z.object({
  credits: z.number().finite(),
  energy: z.number().finite(),
  hp: z.number().finite(),
  shield: z.number().finite(),
  ammo: z.number().finite(),
  custom: z.array(z.object({
    resourceName: z.string().min(1).max(512),
    amount: z.number().finite(),
  }).strict()).max(1_024),
}).strict();

export const SimulatorUnitsResultSchema = z.object({
  offset: pageOffset,
  total: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(10_000),
  truncated: z.boolean(),
  unitDetails: z.array(SimulatorUnitDetailsSchema).max(10_000),
}).strict();

export const SimulatorUnitActionsResultSchema = z.object({
  offset: pageOffset,
  total: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
  truncated: z.boolean().optional(),
  unitId: SimulatorUnitIdSchema,
  recordId: SimulatorRecordIdSchema,
  actions: z.array(z.object({
    actionId: z.string().min(1).max(512),
    actionSection: z.string().min(1).max(512).optional(),
    recordId: SimulatorRecordIdSchema,
    name: z.string().max(4096).nullable(),
    title: z.string().max(4096).nullable(),
    description: z.string().max(16_384).nullable(),
    actionType: z.string().min(1).max(128),
    displayType: z.string().min(1).max(128),
    visible: z.literal(true),
    lockMessage: z.string().max(1024).optional(),
    locked: z.boolean(),
    affordable: z.boolean(),
    queueCount: z.number().int().nonnegative(),
    price: SimulatorActionPriceSchema,
  }).extend(SimulatorActionUnitTypeSchema.shape).strict()).max(10_000),
  buildableUnits: z.array(z.object({
    actionId: z.string().min(1).max(512),
    recordId: SimulatorRecordIdSchema,
    unitType: z.string().min(1).max(512),
    unitName: z.string().min(1).max(512),
    locked: z.boolean(),
    affordable: z.boolean(),
  }).strict()).max(10_000),
}).strict();

const SimulatorNullableUnitIdSchema = SimulatorUnitIdSchema.nullable();
const SimulatorObservationIdSchema = z.string().regex(/^\d+:(?:projectile|effect):\d+$/u);

export const SimulatorUnitRuntimePayloadSchema = z.object({
  unitId: SimulatorUnitIdSchema,
}).strict();

export const SimulatorUnitRuntimeResultSchema = z.object({
  epoch: z.number().int().nonnegative(),
  tick: z.number().int().nonnegative(),
  unitId: SimulatorUnitIdSchema,
  recordId: SimulatorRecordIdSchema,
  parentUnitId: SimulatorNullableUnitIdSchema,
  customTarget1UnitId: SimulatorNullableUnitIdSchema,
  customTarget2UnitId: SimulatorNullableUnitIdSchema,
  attackTargetUnitId: SimulatorNullableUnitIdSchema,
  lastDamagedByUnitId: SimulatorNullableUnitIdSchema,
  attachmentSlots: z.array(z.object({
    slot: z.number().int().nonnegative(),
    name: z.string().max(512).nullable(),
    unitId: SimulatorNullableUnitIdSchema,
  }).strict()).max(1_024),
  transportUnitIds: z.array(SimulatorUnitIdSchema).max(10_000),
  waypoints: z.array(z.object({
    index: z.number().int().nonnegative(),
    type: z.string().min(1).max(128),
    x: z.number().finite().nullable(),
    y: z.number().finite().nullable(),
    targetUnitId: SimulatorNullableUnitIdSchema,
  }).strict()).max(10_000),
  actionQueue: z.array(z.object({
    index: z.number().int().nonnegative(),
    recordId: SimulatorRecordIdSchema,
    actionId: z.string().max(512).nullable(),
    progress: z.number().finite().nullable(),
  }).strict()).max(10_000),
  actionCooldowns: z.array(z.object({
    actionId: z.string().max(512),
    remainingTicks: z.number().int().nonnegative(),
  }).strict()).max(10_000),
  animation: z.object({
    name: z.string().max(512).nullable(),
    time: z.number().finite(),
    speed: z.number().finite(),
    active: z.boolean(),
  }).strict(),
}).strict();

const SimulatorObservationPageBaseShape = {
  epoch: z.number().int().nonnegative(),
  tick: z.number().int().nonnegative(),
  cursor: z.number().int().nonnegative(),
  nextCursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  total: z.number().int().nonnegative(),
};

export const SimulatorProjectilesPayloadSchema = z.object({
  cursor: z.number().int().nonnegative().default(0),
  limit: SimulatorPageLimitSchema,
  recordId: SimulatorRecordIdSchema.optional(),
  sourceUnitId: SimulatorUnitIdSchema.optional(),
  targetUnitId: SimulatorUnitIdSchema.optional(),
  tag: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(512).optional(),
  attachedUnitId: SimulatorUnitIdSchema.optional(),
  active: z.boolean().optional(),
}).strict();

export const SimulatorProjectileObservationSchema = z.object({
  observationId: SimulatorObservationIdSchema,
  recordId: SimulatorRecordIdSchema,
  sourceUnitId: SimulatorNullableUnitIdSchema,
  targetUnitId: SimulatorNullableUnitIdSchema,
  attachedUnitId: SimulatorNullableUnitIdSchema,
  name: z.string().max(512).nullable(),
  tags: z.array(z.string().max(128)).max(1_024),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  active: z.boolean(),
}).strict();

export const SimulatorProjectilesResultSchema = z.object({
  ...SimulatorObservationPageBaseShape,
  items: z.array(SimulatorProjectileObservationSchema).max(1_000),
}).strict();

export const SimulatorEffectsPayloadSchema = z.object({
  cursor: z.number().int().nonnegative().default(0),
  limit: SimulatorPageLimitSchema,
  recordId: SimulatorRecordIdSchema.optional(),
  sourceUnitId: SimulatorUnitIdSchema.optional(),
  targetUnitId: SimulatorUnitIdSchema.optional(),
  tag: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(512).optional(),
  attachedUnitId: SimulatorUnitIdSchema.optional(),
  active: z.boolean().optional(),
}).strict();

export const SimulatorEffectObservationSchema = z.object({
  observationId: SimulatorObservationIdSchema,
  recordId: SimulatorRecordIdSchema,
  sourceUnitId: SimulatorNullableUnitIdSchema,
  targetUnitId: SimulatorNullableUnitIdSchema,
  attachedUnitId: SimulatorNullableUnitIdSchema,
  name: z.string().max(512).nullable(),
  tags: z.array(z.string().max(128)).max(1_024),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  active: z.boolean(),
}).strict();

export const SimulatorEffectsResultSchema = z.object({
  ...SimulatorObservationPageBaseShape,
  items: z.array(SimulatorEffectObservationSchema).max(1_000),
}).strict();

export const SimulatorEventsFilterSchema = z.object({
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(1_000).optional(),
  recordIds: z.array(SimulatorRecordIdSchema).max(1_000).optional(),
  eventTypes: z.array(z.string().min(1).max(256)).max(256).optional(),
  phases: z.array(SimulatorEventSchema.shape.phase).max(16).optional(),
  actorIds: z.array(SimulatorUnitIdSchema).max(10_000).optional(),
  targetIds: z.array(SimulatorUnitIdSchema).max(10_000).optional(),
  fromTick: z.number().int().nonnegative().optional(),
  toTick: z.number().int().nonnegative().optional(),
}).strict();

export const SimulatorEventsPayloadSchema = z.object({
  ...SimulatorEventsFilterSchema.shape,
  eventStatus: z.object({
    targetTick: z.number().int().min(0).max(2_147_483_647),
    waitMs: z.number().int().min(0).max(100),
  }).strict().optional(),
  clientId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u).optional(),
  ackCursor: z.number().int().nonnegative().optional(),
  reliable: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (value.fromTick !== undefined && value.toTick !== undefined && value.fromTick > value.toTick) {
    context.addIssue({ code: "custom", message: "fromTick 不能大于 toTick", path: ["fromTick"] });
  }
  if (value.clientId === undefined && (value.ackCursor !== undefined || value.reliable !== undefined)) {
    context.addIssue({ code: "custom", message: "ackCursor/reliable 必须与 clientId 一起使用", path: ["clientId"] });
  }
});

export const SimulatorLogicTraceSchema = z.object({
  kind: z.literal("logic"),
  action: z.enum(["start", "stop", "status"]),
  unitId: SimulatorUnitIdSchema.optional(),
  actionId: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(4096).optional(),
  fromTick: z.number().int().nonnegative().max(2147483647).optional(),
  toTick: z.number().int().nonnegative().max(2147483647).optional(),
}).strict();

export const SimulatorLogicReadSchema = SimulatorLogicTraceSchema.extend({
  action: z.enum(["read","run"]),
  runId: z.string().regex(/^run-[a-zA-Z0-9_.-]+\.json$/u).max(255).optional(),
  rootCauseId: z.string().min(1).max(256).optional(),
  offset: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(200).default(40),
}).strict().superRefine((q,ctx)=>{
  if ((q.action === "run") !== (q.runId !== undefined)) ctx.addIssue({code:"custom",message:"仅 run 需要提供 runId"});
  if ((q.fromTick ?? 0) > (q.toTick ?? Infinity)) ctx.addIssue({code:"custom",message:"Tick 范围无效"});
});
export type SimulatorLogicRead = z.infer<typeof SimulatorLogicReadSchema>;

export const SimulatorEventChainQuerySchema = z.object({
  runId: z.string().regex(/^run-[a-zA-Z0-9_.-]+\.json$/u).max(255),
  eventId: z.string().regex(/^event:(0|[1-9]\d{0,9}):[1-9]\d{0,15}$/u, "请提供 event:<epoch>:<sequence>"),
  epoch: z.number().int().min(0).max(2_147_483_647).optional(),
  direction: z.enum(["upstream", "downstream", "both"]).default("both"),
  depth: z.number().int().min(1).max(64).default(8),
  offset: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(500).default(50),
  compact: z.boolean().default(false),
}).strict().refine(q => q.epoch === undefined || q.epoch === Number(q.eventId.split(":")[1]),
  { message: "事件编号与 epoch 不匹配" });
export type SimulatorEventChainQuery = z.input<typeof SimulatorEventChainQuerySchema>;

export const SimulatorLogicStatusSchema = SimulatorLogicTraceSchema.omit({action:true}).extend({
  enabled:z.boolean(), exhausted:z.boolean(), emitted:z.number().int().nonnegative(),
  limit:z.number().int().positive(), traceCursor:z.number().int().nonnegative().safe(),
  eventsCursor:z.number().int().nonnegative().safe(),
}).strict();

export const SimulatorTracePayloadSchema = z.discriminatedUnion("kind", [
  SimulatorLogicTraceSchema,
  z
    .object({
      kind: z.literal("pathNodes"),
      pathId: z.string().regex(/^[a-f0-9]{64}:\d+$/u),
      cursor: z.number().int().nonnegative().max(2_147_483_647).default(0),
      limit: z.number().int().min(1).max(10_000).default(1_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("events"),
      ...SimulatorEventsFilterSchema.shape,
    })
    .strict(),
]);

export const SimulatorPathNodeTracePageSchema = z
  .object({
    kind: z.literal("pathNodes"),
    pathId: z.string().regex(/^[a-f0-9]{64}:\d+$/u),
    epoch: z.number().int().nonnegative(),
    tick: z.number().int().nonnegative(),
    cursor: z.number().int().nonnegative(),
    nextCursor: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    total: z.number().int().nonnegative(),
    items: z.array(z.object({
      index: z.number().int().nonnegative(),
      tileX: z.number().int(),
      tileY: z.number().int(),
    }).strict()).max(10_000),
  })
  .strict();

export const SimulatorTraceEventPageSchema = z
  .object({
    kind: z.literal("events"),
    cursor: z.number().int().nonnegative(),
    nextCursor: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    retainedBytes: z.number().int().nonnegative(),
    items: z.array(SimulatorEventSchema).max(1_000),
  })
  .strict();

const SimulatorUnsafeClassNameSchema = z.string().min(1).max(1024);
export const SimulatorUnsafeHandleSchema = z.string().regex(/^o[1-9]\d{0,18}$/u);

export type SimulatorUnsafeArgument =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "byte" | "short" | "int"; readonly value: number }
  | { readonly kind: "long" | "float" | "double"; readonly value: string }
  | { readonly kind: "char" | "string"; readonly value: string }
  | { readonly kind: "handle"; readonly handle: string }
  | { readonly kind: "class"; readonly className: string }
  | { readonly kind: "enum"; readonly className: string; readonly constant: string }
  | {
      readonly kind: "array";
      readonly componentType: string;
      readonly items: readonly SimulatorUnsafeArgument[];
    };

export const SimulatorUnsafeArgumentSchema: z.ZodType<SimulatorUnsafeArgument> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("null") }).strict(),
    z.object({ kind: z.literal("boolean"), value: z.boolean() }).strict(),
    z.object({ kind: z.literal("byte"), value: z.number().int().min(-128).max(127) }).strict(),
    z.object({ kind: z.literal("short"), value: z.number().int().min(-32_768).max(32_767) }).strict(),
    z.object({ kind: z.literal("int"), value: z.number().int().min(-2_147_483_648).max(2_147_483_647) }).strict(),
    z.object({ kind: z.literal("long"), value: z.string().regex(/^-?\d+$/u).max(20) }).strict(),
    z.object({ kind: z.literal("float"), value: z.string().min(1).max(64) }).strict(),
    z.object({ kind: z.literal("double"), value: z.string().min(1).max(128) }).strict(),
    z.object({ kind: z.literal("char"), value: z.string().length(1) }).strict(),
    z.object({ kind: z.literal("string"), value: z.string().max(4 * 1024 * 1024) }).strict(),
    z.object({ kind: z.literal("handle"), handle: SimulatorUnsafeHandleSchema }).strict(),
    z.object({ kind: z.literal("class"), className: SimulatorUnsafeClassNameSchema }).strict(),
    z.object({
      kind: z.literal("enum"),
      className: SimulatorUnsafeClassNameSchema,
      constant: z.string().min(1).max(512),
    }).strict(),
    z.object({
      kind: z.literal("array"),
      componentType: SimulatorUnsafeClassNameSchema,
      items: z.array(SimulatorUnsafeArgumentSchema).max(100_000),
    }).strict(),
  ]),
);

export type SimulatorUnsafeValue = SimulatorUnsafeArgument | { readonly kind: "void" };
export const SimulatorUnsafeValueSchema: z.ZodType<SimulatorUnsafeValue> = z.union([
  SimulatorUnsafeArgumentSchema,
  z.object({ kind: z.literal("void") }).strict(),
]);

const unsafeParameters = {
  parameterTypes: z.array(SimulatorUnsafeClassNameSchema).max(256).default([]),
  arguments: z.array(SimulatorUnsafeArgumentSchema).max(256).default([]),
};

export const SimulatorUnsafePayloadSchema = z
  .discriminatedUnion("operation", [
    z.object({
      operation: z.literal("construct"),
      className: SimulatorUnsafeClassNameSchema,
      ...unsafeParameters,
    }).strict(),
    z.object({
      operation: z.literal("invoke"),
      className: SimulatorUnsafeClassNameSchema,
      target: SimulatorUnsafeArgumentSchema.optional(),
      member: z.string().min(1).max(512),
      ...unsafeParameters,
    }).strict(),
    z.object({
      operation: z.literal("getField"),
      className: SimulatorUnsafeClassNameSchema,
      target: SimulatorUnsafeArgumentSchema.optional(),
      member: z.string().min(1).max(512),
    }).strict(),
    z.object({
      operation: z.literal("setField"),
      className: SimulatorUnsafeClassNameSchema,
      target: SimulatorUnsafeArgumentSchema.optional(),
      member: z.string().min(1).max(512),
      value: SimulatorUnsafeArgumentSchema,
    }).strict(),
    z.object({
      operation: z.literal("release"),
      handle: SimulatorUnsafeHandleSchema,
    }).strict(),
  ])
  .superRefine((value, context) => {
    if (
      (value.operation === "construct" || value.operation === "invoke")
      && value.parameterTypes.length !== value.arguments.length
    ) {
      context.addIssue({ code: "custom", message: "parameterTypes 与 arguments 数量必须相同" });
    }
  });

export const SimulatorUnsafeResultSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("construct"), tainted: z.literal(true), value: SimulatorUnsafeValueSchema }).strict(),
  z.object({ operation: z.literal("invoke"), tainted: z.literal(true), value: SimulatorUnsafeValueSchema }).strict(),
  z.object({ operation: z.literal("getField"), tainted: z.literal(true), value: SimulatorUnsafeValueSchema }).strict(),
  z.object({ operation: z.literal("setField"), tainted: z.literal(true), value: z.object({ kind: z.literal("void") }).strict() }).strict(),
  z.object({ operation: z.literal("release"), tainted: z.literal(true), released: z.boolean() }).strict(),
]);

export type SimulatorTracePayload = z.infer<typeof SimulatorTracePayloadSchema>;
export type SimulatorPathNodeTracePage = z.infer<typeof SimulatorPathNodeTracePageSchema>;
export type SimulatorTraceEventPage = z.infer<typeof SimulatorTraceEventPageSchema>;
export type SimulatorUnsafePayload = z.infer<typeof SimulatorUnsafePayloadSchema>;
export type SimulatorUnsafeResult = z.infer<typeof SimulatorUnsafeResultSchema>;

export const SimulatorSyncPayloadSchema = z
  .object({
    mods: z
      .array(
        z
          .object({
            id: SimulatorModIdSchema,
            path: z.string().min(1).max(32_767),
          })
          .strict(),
      )
      .max(256),
  })
  .strict();

export const SimulatorSyncResultSchema = z
  .object({
    mode: z.enum(["none", "fast", "units", "world"]),
    epoch: z.number().int().nonnegative(),
    tick: z.number().int().nonnegative(),
    changedCount: z.number().int().nonnegative(),
    changedPaths: z.array(z.string().min(1).max(4096)).max(1_000),
  })
  .strict();

export const SimulatorReloadResultSchema = z
  .object({
    mode: z.enum(["reload_units", "quick_reload"]),
    reloaded: z.boolean(),
    activeModCount: z.number().int().nonnegative(),
    customUnitTypeCount: z.number().int().nonnegative(),
    tick: z.number().int().nonnegative(),
    reason: z.literal("no_custom_units").optional(),
  })
  .strict();

export const SimulatorLocalConfigSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    simulatorHome: z.string().min(1).optional(),
    simulatorSource: z.enum(["managed", "external"]).optional(),
    sources: z.record(SimulatorModIdSchema, z.string().min(1)).default({}),
    projects: z.record(SimulatorModIdSchema, z.string().min(1)).default({}),
    archives: z
      .record(
        SimulatorModIdSchema,
        z
          .object({
            format: z.enum(["rwmod", "zip"]),
            sourcePath: z.string().min(1),
            runtimePath: z.string().min(1),
            sha256: Sha256Schema,
            sizeBytes: z.number().int().min(1).max(512 * 1024 * 1024),
            fileCount: z.number().int().min(1).max(100_000),
            uncompressedBytes: z.number().int().min(1).max(2 * 1024 * 1024 * 1024),
          })
          .strict(),
      )
      .default({}),
  })
  .strict();

export const SimulatorSessionRegistrationSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    sessionId: SimulatorSessionIdSchema,
    token: SimulatorSessionTokenSchema,
    pid: z.number().int().positive(),
    host: z.literal("127.0.0.1"),
    port: z.number().int().min(1).max(65_535),
    protocolVersion: z.literal(SIMULATOR_PROTOCOL_VERSION),
    schemaHash: Sha256Schema,
    engineBuildHash: Sha256Schema,
    gameVersion: z.literal(SIMULATOR_GAME_VERSION),
    projectId: SimulatorModIdSchema,
    map: RelativePathSchema,
    requestedMap: RelativePathSchema.optional(),
    requestedSeed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    noNukes: z.boolean().optional(),
    requestedNoNukes: z.boolean().optional(),
    aiDifficulty: z.number().int().optional(),
    projectHash: Sha256Schema.optional(),
    dependencyHash: Sha256Schema.optional(),
    initialStateHash: Sha256Schema.optional(),
    opening: z.object({
      mode: z.enum(["gui", "headless"]), tick: z.number().int().nonnegative(), gameTimeMillis: z.number().int(),
      teamsHash: Sha256Schema, unitsHash: Sha256Schema, rngHash: Sha256Schema,
    }).strict().optional(),
    engineVersion: z.string().min(1).max(64).optional(),
    engineSource: z.enum(["classpath", "jpackage"]).optional(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647),
    startedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type SimulatorHandshakePayload = z.infer<typeof SimulatorHandshakePayloadSchema>;
export type SimulatorRecordId = z.infer<typeof SimulatorRecordIdSchema>;
export type SimulatorRequest = z.infer<typeof SimulatorRequestSchema>;
export type SimulatorResponse = z.infer<typeof SimulatorResponseSchema>;
export type SimulatorEvent = z.infer<typeof SimulatorEventSchema>;
export type SimulatorEventPage = z.infer<typeof SimulatorEventPageSchema>;
export type SimulatorStateHashes = z.infer<typeof SimulatorStateHashesSchema>;
const fieldNames = z.array(z.string().trim().min(1).max(512)).max(128);
export const LiveInspectSchema = z.object({ unitId: SimulatorUnitIdSchema, resources: fieldNames, memory: fieldNames }).strict();
export const LiveSnapshotSchema = z.object({
  unit: SimulatorUnitDetailsSchema, runtime: SimulatorUnitRuntimeResultSchema,
  fields: z.array(z.union([SimulatorMutationResultSchema, z.object({
    kind: z.enum(["resource", "memory"]), name: z.string(), unavailable: z.string().min(1),
  }).strict()])).max(256),
}).strict();
export type SimulatorStatus = z.infer<typeof SimulatorStatusSchema>;
export type SimulatorState = z.infer<typeof SimulatorStateSchema>;
export type SimulatorStateChange = z.infer<typeof SimulatorStateChangeSchema>;
export type SimulatorStateDeltaPayload = z.infer<typeof SimulatorStateDeltaPayloadSchema>;
export type SimulatorEngineCommand = z.infer<typeof SimulatorEngineCommandSchema>;
export type SimulatorCommandPayload = z.infer<typeof SimulatorCommandPayloadSchema>;
export type SimulatorCommandResult = z.infer<typeof SimulatorCommandResultSchema>;
export type SimulatorControlPayload = z.infer<typeof SimulatorControlPayloadSchema>;
export type SimulatorQueryPayload = z.infer<typeof SimulatorQueryPayloadSchema>;
export type SimulatorQueryResult = z.infer<typeof SimulatorQueryResultSchema>;
export type SimulatorSpawnPayload = z.infer<typeof SimulatorSpawnPayloadSchema>;
export type SimulatorUnitPayload = z.infer<typeof SimulatorUnitPayloadSchema>;
export type SimulatorUnitDetails = z.infer<typeof SimulatorUnitDetailsSchema>;
export type SimulatorUnitsPayload = z.infer<typeof SimulatorUnitsPayloadSchema>;
export type SimulatorUnitsResult = z.infer<typeof SimulatorUnitsResultSchema>;
export type SimulatorUnitActionsResult = z.infer<typeof SimulatorUnitActionsResultSchema>;
export type SimulatorUnitRuntimePayload = z.infer<typeof SimulatorUnitRuntimePayloadSchema>;
export type SimulatorUnitRuntimeResult = z.infer<typeof SimulatorUnitRuntimeResultSchema>;
export type SimulatorProjectilesPayload = z.infer<typeof SimulatorProjectilesPayloadSchema>;
export type SimulatorProjectilesResult = z.infer<typeof SimulatorProjectilesResultSchema>;
export type SimulatorEffectsPayload = z.infer<typeof SimulatorEffectsPayloadSchema>;
export type SimulatorEffectsResult = z.infer<typeof SimulatorEffectsResultSchema>;
export type SimulatorEventsPayload = z.infer<typeof SimulatorEventsPayloadSchema>;
export type SimulatorAiDifficulty = z.infer<typeof SimulatorAiDifficultySchema>;
export type SimulatorUnitProperty = z.infer<typeof SimulatorUnitPropertySchema>;
export type SimulatorMutationPayload = z.infer<typeof SimulatorMutationPayloadSchema>;
export type SimulatorMutationResult = z.infer<typeof SimulatorMutationResultSchema>;
export type SimulatorSyncPayload = z.infer<typeof SimulatorSyncPayloadSchema>;
export type SimulatorSyncResult = z.infer<typeof SimulatorSyncResultSchema>;
export type SimulatorReloadResult = z.infer<typeof SimulatorReloadResultSchema>;
export type SimulatorLocalConfig = z.infer<typeof SimulatorLocalConfigSchema>;
export type SimulatorSessionRegistration = z.infer<typeof SimulatorSessionRegistrationSchema>;
