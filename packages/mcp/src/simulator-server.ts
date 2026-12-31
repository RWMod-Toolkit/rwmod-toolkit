import { randomUUID } from "node:crypto";
import { open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  profileSimulator, breakSimulator, balanceSimulator, replaySimulator,
  readSimulatorBatch, simulatorProjection, simulatorAudio, readSimulatorEventChain,
  defaultSimulatorLocalConfigPath,
  getSimulatorLocalStatus,
  loadProjectConfig,
  loadSimulatorScenarioFile,
  writeSimulatorScenarioEvidence,
  summarizeSimulatorScenarioEvidence,
  simulatorScenarioFailureEvidence,
  SimulatorScenarioError,
  refreshSimulatorSession,
  syncSimulatorSessions,
  acquireSimulatorInputLock,
  readSimulatorInputs,
  resolveSimulatorMap,
  listSimulatorSessions,
  openSimulatorSession,
  readSimulatorLogic,
  readSimulatorSession,
  runSimulatorScenario,
  executeUnsafeSimulatorRequest,
  startSimulatorSession, startSimulatorGui, type StartSimulatorGuiOptions,
  inspectSimulator, queueSimulatorAction, untilSimulator, waitSimulatorStep,
  type SimulatorExecuteOptions,
  type SimulatorOperation,
  type SimulatorOperationInput,
  type SimulatorOperationResult,
  type StartSimulatorOptions,
} from "@rwmod/core";
import {
  SIMULATOR_RUN_RECORD_VERSION,
  SimulatorScenarioRunRecordSchema,
  SimulatorCommandPayloadSchema,
  SimulatorAiDifficultySchema,
  SimulatorControlPayloadSchema,
  SimulatorMutationPayloadSchema,
  SimulatorEffectsPayloadSchema,
  SimulatorProjectilesPayloadSchema,
  SimulatorQueryPayloadSchema,
  SimulatorScenarioSchema,
  SimulatorSpawnPayloadSchema,
  SIMULATOR_RECORD_ID_HELP,
  SimulatorTracePayloadSchema,
  SimulatorLogicReadSchema,
  type SimulatorEventChainQuery, SimulatorEventChainQuerySchema,
  type SimulatorLogicRead,
  SimulatorUnsafePayloadSchema,
  SimulatorUnitRuntimePayloadSchema,
  SimulatorUnitPayloadSchema,
  SimulatorUnitsPayloadSchema,
  SimulatorActionsPayloadSchema,
  type JsonValue,
} from "@rwmod/schema";
import { McpServer, type CallToolResult, type JSONObject } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_ARTIFACT_BYTES = 1_048_576;
const DEFAULT_ARTIFACT_BYTES = 65_536;

const SessionIdSchema = z.string().regex(/^[a-f0-9]{32}$/u).describe("仿真会话 ID");
const RecordIdSchema = z.string().min(3).max(2_048).regex(
  /^(?:unit:\d+|action:\d+:.+|queue:\d+:.+:\d+|projectile:\d+:\d+|effect:\d+:\d+|event:\d+:\d+)$/u,
);
const TimeoutSchema = z.number().int().min(100).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS);
const UnitIdSchema = z.string().regex(/^\d+$/u).describe("原版对象 ID");
const UnitPropertyInputSchema = z.enum([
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
const ResourceOperationInputSchema = z.enum(["read", "add", "subtract", "set"]);
const MemoryOperationInputSchema = z.enum(["read", "set", "setElement", "append", "clear", "shrink"]);
const MemoryScalarInputSchema = z.union([
  z.number().finite(), z.boolean(), z.string().max(4096), z.null(),
]);
const MemoryValueInputSchema = z.union([
  MemoryScalarInputSchema,
  z.array(z.number().finite()).max(10_001),
  z.array(z.boolean()).max(10_001),
  z.array(z.union([UnitIdSchema, z.null()])).max(10_001),
]);
const TagOperationInputSchema = z.enum(["add", "remove", "set"]);
const TagNameInputSchema = z.string().trim().min(1).max(128)
  .refine((value) => !value.includes(",") && !/[\r\n]/u.test(value), "标签名不能包含逗号或换行");

function requireMutationValue(
  input: { readonly operation: string; readonly value?: unknown },
  context: z.RefinementCtx,
): void {
  const isRead = input.operation === "read";
  if (isRead === (input.value !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["value"],
      message: isRead ? "读取操作不能提供 value" : "写入操作必须提供 value",
    });
  }
}
const JsonOutputSchema = z.object({ result: z.json() }).strict();
const ReadOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const MutatingAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const SessionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const ProjectRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .superRefine((value, context) => {
    const normalized = value.replaceAll("\\", "/");
    if (value.includes("\0") || normalized.startsWith("/") || /^[a-zA-Z]:\//u.test(normalized)
      || normalized.split("/").includes("..")) {
      context.addIssue({ code: "custom", message: "路径必须是项目根内的相对路径，不能包含 .." });
    }
  })
  .transform((value) => value.replaceAll("\\", "/").normalize("NFC"));

const ArtifactPathSchema = ProjectRelativePathSchema.describe(".rwmod/simulator/runs 内的相对文件路径");
const EventsPayloadSchema = z.object({
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(1_000).default(100),
  clientId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u).optional(),
  ackCursor: z.number().int().nonnegative().optional(),
  reliable: z.boolean().optional(),
  recordIds: z.array(RecordIdSchema).max(1_000).optional(),
  eventTypes: z.array(z.string().min(1).max(256)).max(256).optional(),
  phases: z.array(z.enum([
    "session", "load", "command", "world", "combat", "economy", "logic", "ai", "map", "state", "render", "trace",
  ])).max(16).optional(),
  actorIds: z.array(UnitIdSchema).max(10_000).optional(),
  targetIds: z.array(UnitIdSchema).max(10_000).optional(),
  fromTick: z.number().int().nonnegative().optional(),
  toTick: z.number().int().nonnegative().optional(),
}).strict();

const RunScenarioInputSchema = z.object({
  sessionId: SessionIdSchema,
  path: ProjectRelativePathSchema.describe("tests/simulator 或 .rwmod/simulator/scenarios 内的场景").optional(),
  scenario: z.json().optional(),
  structuredOnly: z.boolean().optional(),
  timeoutMs: TimeoutSchema,
}).strict().refine((input) => Number(input.path !== undefined) + Number(input.scenario !== undefined) === 1, {
  message: "必须且只能提供 path 或 scenario 之一",
});

const UnsafeInvokeInputSchema = z.object({
  sessionId: SessionIdSchema,
  request: z.json().describe("SimulatorUnsafePayload；等同 --unsafe-dev 协议请求"),
  timeoutMs: TimeoutSchema,
}).strict();

export interface SimulatorMcpArtifact {
  readonly path: string;
  readonly sizeBytes: number;
  readonly offset: number;
  readonly count: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
  readonly encoding: "base64";
  readonly data: string;
}

export interface SimulatorMcpRuntime {
  balance?(input: unknown, timeoutMs: number, signal: AbortSignal): Promise<unknown>;
  replay?(input: unknown): Promise<unknown>;
  readChain?(query: SimulatorEventChainQuery): Promise<unknown>;
  readBatch?(batchId: string, offset: number, limit: number): Promise<unknown>;
  audio?(sessionId: string, payload: unknown, timeoutMs: number, signal: AbortSignal): ReturnType<typeof simulatorAudio>;
  readLogic?(query:SimulatorLogicRead, sessionId:string|undefined,timeoutMs:number):Promise<unknown>;
  gui?(options: StartSimulatorGuiOptions): Promise<unknown>;
  start(options: StartSimulatorOptions): Promise<unknown>;
  list(): Promise<unknown>;
  component?(): Promise<unknown>;
  identity?(sessionId: string): Promise<{ engineBuildHash: string; projectHash?: string | undefined }>;
  execute<O extends SimulatorOperation>(
    sessionId: string,
    operation: O,
    input: SimulatorOperationInput<O>,
    options?: SimulatorExecuteOptions,
  ): Promise<SimulatorOperationResult<O>>;
  executeUnsafe(
    sessionId: string,
    input: Parameters<typeof executeUnsafeSimulatorRequest>[1],
    options?: SimulatorExecuteOptions,
  ): ReturnType<typeof executeUnsafeSimulatorRequest>;
  sync(sessionId: string, timeoutMs: number): Promise<unknown>;
  runScenario(sessionId: string, scenario: unknown, timeoutMs: number, path?: string): Promise<unknown>;
  loadScenario(path: string): Promise<unknown>;
  getArtifact(path: string, offset: number, limit: number): Promise<SimulatorMcpArtifact>;
}

export interface SimulatorMcpServerOptions {
  readonly allowUnsafeDev?: boolean;
}

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function asJsonObject(value: unknown): JSONObject {
  const json = JSON.parse(JSON.stringify(value));
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new TypeError("MCP 结果必须是对象");
  }
  return json as JSONObject;
}

function success(value: unknown, structuredOnly = false): CallToolResult {
  const output = asJsonObject({ result: value });
  return {
    content: structuredOnly ? [] : [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

function failure(error: unknown): CallToolResult {
  const code = error instanceof Error && "code" in error && typeof error.code === "string"
    ? `（${error.code}）`
    : "";
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && "code" in error && "details" in error && error.details !== undefined) {
    const output = asJsonObject({ result: { error: { code: error.code, message, details: error.details } } });
    return { isError: true, structuredContent: output, content: [{ type: "text", text: JSON.stringify(output) }] };
  }
  return { isError: true, content: [{ type: "text", text: `请求失败${code}：${message}` }] };
}

async function execute(
  operation: () => unknown | Promise<unknown>,
  signal: AbortSignal,
  structuredOnly = false,
): Promise<CallToolResult> {
  try {
    signal.throwIfAborted();
    const result = await operation();
    signal.throwIfAborted();
    return success(result, structuredOnly);
  } catch (error) {
    return failure(error);
  }
}

function sessionRequest<O extends SimulatorOperation>(
  runtime: SimulatorMcpRuntime,
  sessionId: string,
  operation: O,
  payload: SimulatorOperationInput<O>,
  timeoutMs: number,
): Promise<SimulatorOperationResult<O>> {
  return runtime.execute(sessionId, operation, payload, { timeoutMs });
}

async function mutationRequest(
  runtime: SimulatorMcpRuntime,
  sessionId: string,
  payload: unknown,
  timeoutMs: number,
): Promise<unknown> {
  return sessionRequest(runtime, sessionId, "mutate", SimulatorMutationPayloadSchema.parse(payload), timeoutMs);
}

export function createLocalSimulatorMcpRuntime(
  projectInput: string,
  localConfigPath = defaultSimulatorLocalConfigPath(),
): SimulatorMcpRuntime {
  const project = resolve(projectInput);
  const registration = (sessionId: string) => readSimulatorSession(project, sessionId);
  return {
    balance: (input, timeoutMs, signal) => balanceSimulator(project, localConfigPath, input, timeoutMs, signal),
    replay: input => replaySimulator(project, input),
    gui: (options) => startSimulatorGui(project, { ...options, localConfigPath }),
    start: (options) => startSimulatorSession(project, { ...options, localConfigPath }),
    list: () => listSimulatorSessions(project),
    component: async () => (await getSimulatorLocalStatus(localConfigPath) as { component: unknown }).component,
    identity: async (sessionId) => {
      const { engineBuildHash, projectHash } = await registration(sessionId);
      return { engineBuildHash, projectHash };
    },
    readChain: query => readSimulatorEventChain(project, query),
    readBatch: async (batchId, offset, limit) => {
      const { root, config } = await loadProjectConfig(project);
      return readSimulatorBatch(root, config.projectId, batchId, offset, limit);
    },
    audio: async (sessionId, input, timeoutMs, signal) => {
      const { root } = await loadProjectConfig(project);
      return simulatorAudio(root, openSimulatorSession(await registration(sessionId)), input, timeoutMs, signal);
    },
    readLogic: async (query,id,timeoutMs)=>readSimulatorLogic(project,query,id?openSimulatorSession(await registration(id)):undefined,timeoutMs),
    execute: async <O extends SimulatorOperation>(sessionId: string, operation: O, input: SimulatorOperationInput<O>, options?: SimulatorExecuteOptions) => {
      const current = await registration(sessionId);
      if (operation === "reload_units" || operation === "quick_reload") {
        return await refreshSimulatorSession(project, localConfigPath, current, operation, options) as SimulatorOperationResult<O>;
      }
      return openSimulatorSession(current).execute(operation, input, options);
    },
    executeUnsafe: async (sessionId, input, options) =>
      executeUnsafeSimulatorRequest(await registration(sessionId), input, options),
    sync: async (sessionId, timeoutMs) => {
      const { synced, hooks } = await syncSimulatorSessions(project, localConfigPath, [sessionId], timeoutMs);
      return { ...synced[0]!.result, ...(hooks ? { hooks } : {}) };
    },
    runScenario: async (sessionId, scenario, timeoutMs, path) => {
      const startedAt = new Date().toISOString();
      const loaded = await loadProjectConfig(project);
      const name = `run-mcp-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`;
      const evidencePath = `${name}-recording/scenario-evidence.json.gz`;
      const recordPath = `${name}.json`;
      const directory = join(loaded.root, ".rwmod", "simulator", "runs");
      const destination = join(directory, evidencePath);
      const session = await registration(sessionId);
      const input = SimulatorScenarioSchema.parse(scenario);
      const lock = await acquireSimulatorInputLock(loaded.root, sessionId, "runScenario");
      try {
        const inputs = await readSimulatorInputs(loaded.root, sessionId);
        const save = async (evidence: unknown, failure?: SimulatorScenarioError) => {
          const summary = summarizeSimulatorScenarioEvidence(evidence);
          const details = failure?.details && typeof failure.details === "object" && !Array.isArray(failure.details)
            ? Object.fromEntries(Object.entries(failure.details).filter(([key]) => key !== "evidence" && key !== "assertions")) : {};
          let evidenceError;
          try { await writeSimulatorScenarioEvidence(destination, evidence); }
          catch (error) {
            evidenceError = { code: "scenario_evidence_failed", message: String(error), stack: null, details: null };
          }
          const record = SimulatorScenarioRunRecordSchema.parse({
            schemaVersion: SIMULATOR_RUN_RECORD_VERSION, status: failure || evidenceError ? "failed" : "success",
            phase: failure ? "run" : evidenceError ? "evidence" : null, pinned: false, startedAt, finishedAt: new Date().toISOString(),
            project: { id: session.projectId, hash: inputs.snapshotProjectHash ?? session.projectHash }, toolkit: { source: "mcp", buildHash: null },
            dependencies: inputs.dependencies, plan: null,
            scenario: { name: input.name, path: path ?? "inline/" + summary["scenarioHash"] + ".rwsim.json", hash: summary["scenarioHash"], content: input },
            map: session.map, seed: session.seed, noNukes: session.noNukes, aiDifficulty: session.aiDifficulty,
            engine: { protocolVersion: session.protocolVersion, schemaHash: session.schemaHash,
              engineBuildHash: session.engineBuildHash, gameVersion: session.gameVersion, source: session.engineSource, version: session.engineVersion },
            startupLogPath: null, recordingDirectory: join(directory, name + "-recording"),
            evidencePath: evidenceError ? null : destination, evidenceError, result: failure ? null : summary, evidence: failure ? summary : null,
            error: failure ? { code: failure.code, message: failure.message, stack: null, details } : evidenceError ?? null,
          });
          await writeFile(join(directory, recordPath), JSON.stringify(record), { flag: "wx" });
          const refs = { evidencePath: evidenceError ? null : evidencePath, recordPath, ...(evidenceError ? { evidenceError } : {}) };
          if (record.error) throw new SimulatorScenarioError(record.error.code, record.error.message, { ...details, evidence: summary, ...refs });
          return { ...summary, ...refs };
        };
        try {
          if (input.map !== undefined) {
            const sources = inputs.sources;
            const expected = await resolveSimulatorMap(input.map, loaded.config.projectId, sources);
            if (expected !== session.map) throw new SimulatorScenarioError("simulator_preconditions_mismatch", "场景地图与当前会话不一致", { expected, actual: session.map });
          }
          const requested = { seed: input.seed, noNukes: input.noNukes, aiDifficulty: input.aiDifficulty === undefined ? undefined : SimulatorAiDifficultySchema.options.indexOf(input.aiDifficulty) - 2 };
          const differences = Object.entries(requested).filter(([key, expected]) => expected !== undefined && expected !== session[key as keyof typeof requested]);
          if (differences.length > 0) throw new SimulatorScenarioError("simulator_preconditions_mismatch", "场景房间设置与当前会话不一致", { differences: differences.map(([key, expected]) => ({ field: key, expected: expected ?? null, actual: session[key as keyof typeof requested] ?? null })) });
          const result = await runSimulatorScenario(session, input,
            { timeoutMs, inputs, waitTimeoutMs: Math.max(timeoutMs, 30_000) });
          return save(result);
        } catch (error) {
          const evidence = simulatorScenarioFailureEvidence(error);
          if (evidence === null || !(error instanceof SimulatorScenarioError)) throw error;
          return await save(evidence, error);
        }
      } finally { await lock.release(); }
    },
    loadScenario: async (path) => {
      const loaded = await loadProjectConfig(project);
      return (await loadSimulatorScenarioFile(loaded.root, path)).scenario;
    },
    getArtifact: async (path, offset, limit) => {
      const loaded = await loadProjectConfig(project);
      const runsRoot = resolve(loaded.root, ".rwmod", "simulator", "runs");
      const root = await realpath(runsRoot);
      const target = resolve(root, path);
      const relativePath = relative(root, target);
      if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
        throw new Error("artifact 路径必须位于 runs 目录内");
      }
      const actual = await realpath(target);
      const actualRelative = relative(root, actual);
      if (isAbsolute(actualRelative) || actualRelative === ".." || actualRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
        throw new Error("artifact 不能通过符号链接逃出 runs 目录");
      }
      const info = await stat(actual);
      if (!info.isFile()) throw new Error("artifact 不是普通文件");
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > info.size) throw new Error("artifact offset 超出文件范围");
      const count = Math.min(limit, info.size - offset);
      const buffer = Buffer.alloc(count);
      const handle = await open(actual, "r");
      try {
        await handle.read(buffer, 0, count, offset);
      } finally {
        await handle.close();
      }
      return {
        path,
        sizeBytes: info.size,
        offset,
        count,
        hasMore: offset + count < info.size,
        ...(offset + count < info.size ? { nextOffset: offset + count } : {}),
        encoding: "base64" as const,
        data: buffer.toString("base64"),
      };
    },
  };
}

export function createSimulatorMcpServer(
  runtime: SimulatorMcpRuntime,
  options: SimulatorMcpServerOptions = {},
): McpServer {
  const server = new McpServer({ name: "rwmod-simulator-mcp-server", version: "0.1.0" });

  server.registerTool("sim_record_id_help", {
    title: "读取分域运行记录 ID 说明",
    description: "返回 unit、action、queue、projectile、effect、event 的 recordId 格式；这些 ID 不写回引擎且不进入状态哈希。",
    inputSchema: z.object({}).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async (_input, request) => execute(() => SIMULATOR_RECORD_ID_HELP, request.mcpReq.signal));

  const live = (sessionId: string): import("@rwmod/core").LiveSession => ({
    sessionId,
    execute: (op, payload, opts) => runtime.execute(sessionId, op, payload, opts),
  });
  const battleFields = {
    ticks: z.number().int().min(1).max(36000).optional(),
    timeoutMs: z.number().int().min(1000).max(3600000).default(60000),
  };
  const liveBattle = { ...battleFields, sessionId: SessionIdSchema, unitId: UnitIdSchema.optional() };
  const battleName = z.string().trim().min(1).max(512);
  const pageLimit = z.number().int().min(1).max(100).optional();
  server.registerTool("sim_profile", {
    title: "采样战斗性能", description: "暂停的无头会话推进指定 Tick，按耗时分别列出单位更新、自动条件和自定义行动。嵌套时间不可相加。",
    inputSchema: z.object({ ...liveBattle, limit: pageLimit }).strict(), outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, ({ sessionId, timeoutMs, ...input }, request) =>
    execute(() => profileSimulator(live(sessionId), input, timeoutMs, request.mcpReq.signal), request.mcpReq.signal));

  server.registerTool("sim_break", {
    title: "运行到事件断点", description: "从暂停状态推进直到命中或到达步数上限。指定 death、resource、action、event 中的一种，前两种须传 unitId。命中后停在该 Tick 边界。",
    inputSchema: z.object({ ...liveBattle, death: z.literal(true).optional(), resource: battleName.optional(),
      action: battleName.optional(), event: battleName.max(256).optional() }).strict(),
    outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, ({ sessionId, timeoutMs, ...input }, request) =>
    execute(() => breakSimulator(live(sessionId), input, timeoutMs, request.mcpReq.signal), request.mcpReq.signal));

  server.registerTool("sim_balance", {
    title: "批量对战", description: "每局启动并关闭独立无头会话，同种子交换站位，统计胜率、伤害、各造价资源对应的伤害和队伍资金变化。record=true 保存事件回放。",
    inputSchema: z.object({ ...battleFields, left: battleName, right: battleName, rounds: z.number().int().min(1).max(50).optional(),
      seed: z.number().int().optional(), map: z.string().min(1).max(4096).optional(), x: z.number().nonnegative().optional(),
      y: z.number().nonnegative().optional(), distance: z.number().positive().optional(), record: z.boolean().optional() }).strict(),
    outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, ({ timeoutMs, ...input }, request) => execute(() => {
    if (!runtime.balance) throw new Error("需要绑定仿真项目");
    return runtime.balance(input, timeoutMs, request.mcpReq.signal);
  }, request.mcpReq.signal));

  const replayId = z.string().min(1).max(255);
  const tick = z.number().int().nonnegative().optional();
  server.registerTool("sim_replay", {
    title: "回放战斗或对照录制", description: "分页回看绑定项目的场景或对战记录，传 against 对齐 epoch 与 Tick，在完整筛选范围内查找首项差异。html=true 导出离线战术回放页。",
    inputSchema: z.object({ runId: replayId, against: replayId.optional(), html: z.boolean().optional(), fromTick: tick, toTick: tick, epoch: tick,
      offset: tick, limit: pageLimit }).strict(), outputSchema: JsonOutputSchema, annotations: SessionAnnotations,
  }, (input, request) => execute(() => {
    if (!runtime.replay) throw new Error("需要绑定仿真项目");
    return runtime.replay(input);
  }, request.mcpReq.signal));

  const selectorFields = {
    unitId: UnitIdSchema.optional(), teamId: z.number().int().min(-1).max(99).optional(),
    unitType: z.string().optional(), tags: z.array(z.string()).optional(),
    hostId: UnitIdSchema.optional(), slot: z.string().optional(),
  };
  const waitFields = {
    epoch: z.number().int().nonnegative().optional(),
    waitTimeoutMs: z.number().int().min(1).max(3600000).optional(),
  };
  const projection = {
    select: z.array(z.string().min(1).max(256)).max(64).optional(),
    structuredOnly: z.boolean().optional().describe("仅当客户端可读取 structuredContent 时启用"),
  };

  server.registerTool("sim_batch_read", {
    title: "回查批次", description: "读取本项目 sim run --brief 保存的批次索引，按页核对运行和证据是否仍在。",
    inputSchema: z.object({ ...projection, batchId: z.string(), offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(500).default(20) }).strict(),
    outputSchema: JsonOutputSchema, annotations: ReadOnlyAnnotations,
  }, async ({ batchId, offset, limit, select, structuredOnly }, request) => execute(async () => {
    if (!runtime.readBatch) throw new Error("当前运行环境未提供批次索引");
    return simulatorProjection(await runtime.readBatch(batchId, offset, limit), select ?? []);
  }, request.mcpReq.signal, structuredOnly));

  server.registerTool("sim_chain", {
    title: "查询事件关系", description: "沿记录中的显式父事件向上游、下游或双向查证，compact 返回紧凑表格。",
    inputSchema: z.object({ ...projection, runId: z.string(), eventId: z.string(), epoch: z.number().optional(),
      direction: z.enum(["upstream", "downstream", "both"]).optional(), depth: z.number().optional(),
      offset: z.number().optional(), limit: z.number().optional(), compact: z.boolean().optional() }).strict(),
    outputSchema: JsonOutputSchema, annotations: ReadOnlyAnnotations,
  }, async ({ select, structuredOnly, ...query }, request) => execute(async () => {
    if (!runtime.readChain) throw new Error("当前运行环境未提供事件链");
    return simulatorProjection(await runtime.readChain(SimulatorEventChainQuerySchema.parse(query)), select ?? []);
  }, request.mcpReq.signal, structuredOnly));

  server.registerTool("sim_audio", {
    title: "观测 GUI 游戏音效", description: "start 开始新观测，read 读取事件，export 保存事件重建 WAV。includeAudio 仅随 export 返回音频附件。",
    inputSchema: z.object({ sessionId: SessionIdSchema, action: z.enum(["start", "stop", "status", "read", "export"]),
      fromTick: z.number().optional(), toTick: z.number().optional(), limit: z.number().optional(),
      includeAudio: z.boolean().optional(), ...projection, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, async ({ sessionId, timeoutMs, includeAudio, structuredOnly, select, ...payload }, request) => {
    let clip: string | undefined;
    const reply = await execute(async () => {
      if (!runtime.audio) throw new Error("当前运行环境未提供声音观测");
      if (includeAudio && payload.action !== "export") throw new Error("仅导出时支持音频附件");
      if (select && !["read", "status"].includes(payload.action)) throw new Error("仅查询音效时支持字段投影");
      const { result, wavBase64 } = await runtime.audio(sessionId, payload, timeoutMs, request.mcpReq.signal);
      clip = wavBase64;
      return simulatorProjection(result, select ?? []);
    }, request.mcpReq.signal, structuredOnly);
    if (includeAudio && clip && !reply.isError) reply.content.push({ type: "audio", mimeType: "audio/wav", data: clip });
    return reply;
  });

  server.registerTool("sim_inspect", {
    title: "同刻读取单位", description: "暂停后按 ID、类型、标签或宿主槽位读取单位和运行时，可附资源和 Memory 名单。",
    inputSchema: z.object({ sessionId: SessionIdSchema, ...selectorFields, ...projection, resources: z.array(z.string()).default([]),
      memory: z.array(z.string()).default([]), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema, annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, resources, memory, timeoutMs, select, structuredOnly, ...selector }, request) =>
    execute(async () => simulatorProjection(await inspectSimulator(live(sessionId), selector, resources, memory, timeoutMs), select ?? []), request.mcpReq.signal, structuredOnly));

  server.registerTool("sim_until", {
    title: "按条件推进", description: "对暂停会话逐 Tick 检查场景 condition，期限为绝对 deadlineTick。仅使用实时字段。",
    inputSchema: z.object({ sessionId: SessionIdSchema, ...waitFields, condition: z.looseObject({ kind: z.string() }),
      deadlineTick: z.number().int().min(0).max(2147483647), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, async ({ sessionId, condition, deadlineTick, timeoutMs, waitTimeoutMs, epoch }, request) =>
    execute(() => untilSimulator(live(sessionId), condition, deadlineTick, { timeoutMs, waitTimeoutMs: waitTimeoutMs ?? 30000,
      epoch, signal: request.mcpReq.signal }), request.mcpReq.signal));

  server.registerTool("sim_start", {
    title: "启动仿真会话",
    description: "为绑定项目启动一个独立 JVM 仿真会话；unsafeDev 会暴露整个 JVM 的反射操作，等同本机任意代码执行。",
    inputSchema: z.object({
      map: z.string().min(1).max(4096).optional(),
      seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
      aiDifficulty: z.enum(["very-easy", "easy", "medium", "hard", "very-hard", "impossible"])
        .optional(),
      noNukes: z.boolean().optional(),
      gui: z.boolean().optional(),
      startPaused: z.boolean().default(false),
      eventLimitBytes: z.number().int().min(1_024).max(1_073_741_824).optional(),
      unsafeDev: z.boolean().default(false),
      timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: SessionAnnotations,
  }, async ({ gui, map, seed, aiDifficulty, noNukes, startPaused, eventLimitBytes, unsafeDev, timeoutMs }, request) =>
    execute(() => {
      if (unsafeDev && options.allowUnsafeDev !== true) {
        throw new Error("MCP 服务未使用 --allow-unsafe-dev 启动，拒绝开启 unsafe-dev");
      }
      if (gui) {
        if (!runtime.gui || unsafeDev || eventLimitBytes !== undefined) throw new Error("不支持此 GUI 启动配置");
        return runtime.gui({ ...(map && { map }), ...(seed !== undefined && { seed }), ...(aiDifficulty && { aiDifficulty }),
          ...(noNukes !== undefined && { noNukes }), startPaused, timeoutMs });
      }
      return runtime.start({
        ...(map === undefined ? {} : { map }),
        ...(seed === undefined ? {} : { seed }),
        ...(eventLimitBytes === undefined ? {} : { eventLimitBytes }),
        ...(aiDifficulty === undefined ? {} : { aiDifficulty }),
        ...(noNukes === undefined ? {} : { noNukes }),
        startPaused,
        unsafeDev,
        timeoutMs,
      });
    }, request.mcpReq.signal));

  server.registerTool("sim_status", {
    title: "核对模拟器组件和会话",
    description: "只读核对启动目标。传入会话 ID 时同时查看该进程的实际构建、地图、Tick 和暂停状态。",
    inputSchema: z.object({ sessionId: SessionIdSchema.optional(), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => execute(async () => {
    const component = await runtime.component?.();
    if (!sessionId) return { component: component ?? null };
    return { component, sessionId, ...await runtime.identity?.(sessionId),
      status: await sessionRequest(runtime, sessionId, "status", {}, timeoutMs) };
  }, request.mcpReq.signal));

  server.registerTool("sim_list", {
    title: "列出仿真会话",
    description: "分页列出绑定项目的会话登记、进程和运行状态。",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(50),
      offset: z.number().int().nonnegative().default(0),
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ limit, offset }, request) => execute(async () => {
    const sessions = await runtime.list();
    if (!Array.isArray(sessions)) throw new Error("会话列表响应不是数组");
    const items = sessions.slice(offset, offset + limit);
    const hasMore = offset + items.length < sessions.length;
    return {
      total: sessions.length,
      count: items.length,
      offset,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
      items,
    };
  }, request.mcpReq.signal));

  server.registerTool("sim_stop", {
    title: "停止仿真会话",
    description: "向指定仿真 JVM 发送停止请求。",
    inputSchema: z.object({ sessionId: SessionIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => execute(
    () => sessionRequest(runtime, sessionId, "control", { action: "stop" }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_sync", {
    title: "同步仿真模组",
    description: "把绑定项目当前启用的模组源同步到指定会话，复用 Java 侧 fast/units/world 热重载判定。",
    inputSchema: z.object({ sessionId: SessionIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => execute(
    () => runtime.sync(sessionId, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_reload_units", {
    title: "完整重载单位数据",
    description: "完整重载全部自定义单位数据，等效 Advanced 沙盒的 Reload units。",
    inputSchema: z.object({ sessionId: SessionIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => execute(() =>
    sessionRequest(runtime, sessionId, "reload_units", {}, timeoutMs),
  request.mcpReq.signal));

  server.registerTool("sim_quick_reload", {
    title: "快速重载活动单位",
    description: "只重载地图上活动单位的数据，等效 Advanced 沙盒的 Quick reload；不会完整加载未活动单位。",
    inputSchema: z.object({ sessionId: SessionIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => execute(() =>
    sessionRequest(runtime, sessionId, "quick_reload", {}, timeoutMs),
  request.mcpReq.signal));

  server.registerTool("sim_control", {
    title: "控制仿真会话",
    description: "GUI 可用 fastForward 设置 speed（1、2、3、4、5、10）或 restoreSpeed 恢复原速度。暂停、恢复、单步或停止仿真；tick-metrics-* 控制无头会话的引擎更新时间采样。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      ...waitFields, wait: z.boolean().optional(), rendered: z.boolean().optional(), targetTick: z.number().int().nonnegative().optional(),
      action: z.enum(["pause", "resume", "step", "wait", "stop", "fastForward", "restoreSpeed", "tick-metrics-start", "tick-metrics-read", "tick-metrics-stop"]),
      count: z.number().int().min(1).max(1_000_000).optional(),
      speed: z.number().int().optional(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, action, count, speed, timeoutMs, epoch, waitTimeoutMs, targetTick, rendered, wait }, request) => execute(async () => {
    if (action === "wait" || wait || rendered || targetTick !== undefined || epoch !== undefined || waitTimeoutMs !== undefined) {
      if (action !== "wait" && action !== "step" || (action === "wait" ? count !== undefined : targetTick !== undefined)) throw new Error("续等仅传 targetTick 和 epoch，步进仅传 count");
      return waitSimulatorStep(live(sessionId), { timeoutMs, epoch, waitTimeoutMs: waitTimeoutMs ?? 30000,
        count: action === "step" ? count ?? 1 : undefined, targetTick, rendered, signal: request.mcpReq.signal });
    }
    if (action === "tick-metrics-start" || action === "tick-metrics-read" || action === "tick-metrics-stop") {
      const sampling = action === "tick-metrics-start" ? "start" : action === "tick-metrics-read" ? "read" : "stop";
      return sessionRequest(runtime, sessionId, "tick_metrics", { action: sampling }, timeoutMs);
    }
    const payload = SimulatorControlPayloadSchema.parse({
      action,
      ...(action === "step" ? { count: count ?? 1 } : {}),
      ...(action === "fastForward" ? { speed } : {}),
    });
    return sessionRequest(runtime, sessionId, "control", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_command", {
    title: "发送仿真命令",
    description: "向原版命令队列发送已排序的 move、attackMove、attack 或 stop 命令。",
    inputSchema: z.object({ sessionId: SessionIdSchema, command: z.json(), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, command, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorCommandPayloadSchema.parse(command);
    return sessionRequest(runtime, sessionId, "command", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_spawn", {
    title: "放置仿真单位",
    description: "在无头或 GUI 会话中按单位类型、队伍和世界坐标放置单位。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitType: z.string().min(1).max(512),
      teamId: z.number().int().nonnegative().default(0),
      x: z.number().finite(),
      y: z.number().finite(),
      direction: z.number().finite().default(0),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitType, teamId, x, y, direction, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorSpawnPayloadSchema.parse({ unitType, teamId, x, y, direction });
    return sessionRequest(runtime, sessionId, "spawn", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_unit", {
    title: "读取仿真单位",
    description: "按原版对象 ID 读取有头窗口中单位的实时位置、生命、移动和攻击数值。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: z.string().regex(/^\d+$/u),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, unitId, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorUnitPayloadSchema.parse({ unitId });
    return sessionRequest(runtime, sessionId, "unit", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_screenshot", {
    title: "读取模拟器画面",
    description: "读取 GUI 会话的下一帧 PNG，包含游戏界面，不截取其他窗口。返回图像及原始像素宽高。",
    inputSchema: z.object({ sessionId: SessionIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, timeoutMs }, request) => {
    try {
      request.mcpReq.signal.throwIfAborted();
      const frame = await sessionRequest(runtime, sessionId, "gui", { action: "screenshot" }, timeoutMs);
      if (frame.action !== "screenshot") throw new Error("未获得模拟器画面");
      const output = success({ sessionId, ...await runtime.identity?.(sessionId), width: frame.width, height: frame.height, frame: frame.frame });
      return { ...output, content: [...output.content, { type: "image" as const, mimeType: "image/png", data: frame.png }] };
    } catch (error) { return failure(error); }
  });

  const position = { sessionId: SessionIdSchema, x: z.number().int().min(0).max(65535),
    y: z.number().int().min(0).max(65535), timeoutMs: TimeoutSchema };
  server.registerTool("sim_click", {
    title: "点击模拟器界面",
    description: "仅向游戏窗口发送左键按下和释放。坐标取自 sim_screenshot，左上角为原点。",
    inputSchema: z.object(position).strict(), outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, async ({ sessionId, x, y, timeoutMs }, request) => execute(() =>
    sessionRequest(runtime, sessionId, "gui", { action: "click", x, y }, timeoutMs), request.mcpReq.signal));

  server.registerTool("sim_scroll", {
    title: "滚动模拟器界面",
    description: "在截图坐标处发送游戏内滚轮，正数向上、负数向下。地图区域可能触发缩放。",
    inputSchema: z.object({ ...position, steps: z.number().int().min(-30).max(30).refine(n => n !== 0) }).strict(),
    outputSchema: JsonOutputSchema, annotations: MutatingAnnotations,
  }, async ({ sessionId, x, y, steps, timeoutMs }, request) => execute(() =>
    sessionRequest(runtime, sessionId, "gui", { action: "scroll", x, y, steps }, timeoutMs), request.mcpReq.signal));

  server.registerTool("sim_units", {
    title: "枚举仿真单位",
    description: "按对象 ID、显示名称、内部类型、标签、队伍、存活、选择和自定义单位条件组合枚举单位。类别间为 AND，同类值为 OR，多标签要求全部命中。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitIds: z.array(UnitIdSchema).max(1_000).optional(),
      recordIds: z.array(RecordIdSchema).max(1_000).optional(),
      names: z.array(z.string().trim().min(1).max(512)).max(1_000).optional(),
      types: z.array(z.string().trim().min(1).max(512)).max(1_000).optional(),
      tags: z.array(TagNameInputSchema).max(1_000).optional(),
      teamIds: z.array(z.number().int().min(-1).max(99)).max(100).optional(),
      alive: z.boolean().optional(),
      selected: z.boolean().optional(),
      custom: z.boolean().optional(),
      offset: z.number().int().min(0).max(2_147_483_647).optional(),
      limit: z.number().int().min(1).max(10_000).default(100),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, unitIds, recordIds, names, types, tags, teamIds, alive, selected, custom, offset, limit, timeoutMs }, request) =>
    execute(async () => {
      const payload = SimulatorUnitsPayloadSchema.parse({
        ...(unitIds === undefined ? {} : { unitIds }),
        ...(recordIds === undefined ? {} : { recordIds }),
        ...(names === undefined ? {} : { names }),
        ...(types === undefined ? {} : { types }),
        ...(tags === undefined ? {} : { tags }),
        ...(teamIds === undefined ? {} : { teamIds }),
        ...(alive === undefined ? {} : { alive }),
        ...(selected === undefined ? {} : { selected }),
        ...(offset === undefined ? {} : { offset }),
        ...(custom === undefined ? {} : { custom }),
        limit,
      });
      return sessionRequest(runtime, sessionId, "units", payload, timeoutMs);
    }, request.mcpReq.signal));

  server.registerTool("sim_unit_actions", {
    title: "读取单位可见行动",
    description: "按对象 ID 读取引擎当前判定为可见的行动标题、描述、价格、锁定状态和生产目标。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      offset: z.number().int().min(0).max(2_147_483_647).optional(),
      limit: z.number().int().min(1).max(10_000).optional(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, unitId, offset, limit, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorActionsPayloadSchema.parse({ unitId, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) });
    return sessionRequest(runtime, sessionId, "unit_actions", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_queue_action", {
    title: "提交或取消单位行动",
    description: "按原版可见性、锁定、重复限制和价格规则提交无坐标行动；返回队列项、资源变化及业务拒绝原因。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      ...selectorFields,
      actionId: z.string().trim().min(1).max(512).optional(),
      actionSection: z.string().trim().min(1).max(512).optional(),
      operation: z.enum(["enqueue", "cancel"]).default("enqueue"),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, actionId, actionSection, operation, timeoutMs, ...selector }, request) => execute(
    () => queueSimulatorAction(live(sessionId), { selector, actionId, actionSection, operation, timeoutMs }),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_complete_action", {
    title: "瞬间完成单位当前行动",
    description: "把指定单位当前工厂或自定义行动队列进度推进到完成。仅支持有头沙盒会话。",
    inputSchema: z.object({ sessionId: SessionIdSchema, unitId: UnitIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "completeAction", unitId }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_select_unit", {
    title: "选中仿真单位",
    description: "清空现有选择并按原版对象 ID 选中指定单位，使选择框与常驻行动可直接观察。",
    inputSchema: z.object({ sessionId: SessionIdSchema, unitId: UnitIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "selectUnit", unitId }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_center_camera_on_unit", {
    title: "镜头居中到仿真单位",
    description: "将有头沙盒镜头中心移动到存活单位，并返回地图边界夹紧后的实际镜头中心。",
    inputSchema: z.object({ sessionId: SessionIdSchema, unitId: UnitIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "centerCameraOnUnit", unitId }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_execute_position_action", {
    title: "按坐标执行单位行动",
    description: "让存活单位按坐标执行可见的地面行动，或从自身放置建筑行动中选择建筑并建造；沿用原版锁定、资源、距离、地形与碰撞判定。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      targetKind: z.enum(["action", "build"]),
      target: z.string().trim().min(1).max(512),
      x: z.number().finite(),
      y: z.number().finite(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, targetKind, target, x, y, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "executePositionAction", unitId, targetKind, target, x, y }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_kill_units", {
    title: "杀死仿真单位",
    description: "让一个或多个单位进入原版完整死亡链，保留死亡动画和效果。仅支持有头沙盒会话。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitIds: z.array(UnitIdSchema).min(1).max(10_000),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitIds, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "killUnits", unitIds }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_set_unit", {
    title: "设置仿真单位属性",
    description: "设置指定单位的安全白名单属性，包括位置、生命、护盾、能量、建造进度和常用战斗数值。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      property: UnitPropertyInputSchema,
      value: z.number().finite(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, property, value, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "setUnitProperty", unitId, property, value }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_trigger_action", {
    title: "调试触发单位行动",
    description: "按 [action_名称] 或 [hiddenAction_名称] 的节名后缀直接完成指定行动，跳过价格、队列、可见性、锁定。mode 为 conditional 时按原版检查顶层 requireConditional，默认 direct 跳过。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      actionName: z.string().trim().min(1).max(512),
      mode: z.enum(["direct", "conditional"]).optional(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, actionName, mode, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "triggerAction", unitId, actionName, ...(mode ? { mode } : {}) }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_resource", {
    title: "读写单位资源",
    description: "按公开名或 l_/g_ 内部名读取、增加、减少或设置指定单位的内置及自定义资源。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      resourceName: z.string().trim().min(1).max(512),
      operation: ResourceOperationInputSchema.default("read"),
      value: z.number().finite().nonnegative().optional(),
      timeoutMs: TimeoutSchema,
    }).strict().superRefine(requireMutationValue),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, resourceName, operation, value, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, operation === "read"
      ? { kind: "resource", unitId, resourceName, operation }
      : { kind: "resource", unitId, resourceName, operation, value: value as number }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_memory", {
    title: "读写单位 Memory",
    description: "按声明类型读取、分页或修改 number/bool/string/unit 及其数组 Memory；数组索引固定为 0..10000。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      memoryName: z.string().trim().min(1).max(512),
      operation: MemoryOperationInputSchema.default("read"),
      value: MemoryValueInputSchema.optional(),
      index: z.number().int().min(0).max(10_000).optional(),
      offset: z.number().int().min(0).max(10_000).optional(),
      limit: z.number().int().min(1).max(1_000).optional(),
      timeoutMs: TimeoutSchema,
    }).strict().superRefine((input, context) => {
      const needsValue = ["set", "setElement", "append"].includes(input.operation);
      if (needsValue !== (input.value !== undefined)) {
        context.addIssue({ code: "custom", path: ["value"], message: needsValue ? "写操作必须提供 value" : "该操作不接受 value" });
      }
      if ((input.operation === "setElement") !== (input.index !== undefined)) {
        context.addIssue({ code: "custom", path: ["index"], message: "只有 setElement 必须提供 index" });
      }
      if (input.operation !== "read" && (input.offset !== undefined || input.limit !== undefined)) {
        context.addIssue({ code: "custom", path: ["offset"], message: "只有 read 接受 offset/limit" });
      }
    }),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, memoryName, operation, value, index, offset, limit, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, {
      kind: "memory", unitId, memoryName, operation,
      ...(value === undefined ? {} : { value }),
      ...(index === undefined ? {} : { index }),
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_unit_runtime", {
    title: "读取单位运行关系",
    description: "只读返回父子引用、customTarget、攻击目标、附件/运输、路径点、行动队列/冷却和动画状态。",
    inputSchema: z.object({ sessionId: SessionIdSchema, unitId: UnitIdSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, unitId, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorUnitRuntimePayloadSchema.parse({ unitId });
    return sessionRequest(runtime, sessionId, "unit_runtime", payload, timeoutMs);
  }, request.mcpReq.signal));

  const observationInput = {
    sessionId: SessionIdSchema,
    cursor: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1_000).default(100),
    recordId: RecordIdSchema.optional(),
    sourceUnitId: UnitIdSchema.optional(),
    targetUnitId: UnitIdSchema.optional(),
    tag: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(512).optional(),
    attachedUnitId: UnitIdSchema.optional(),
    active: z.boolean().optional(),
    timeoutMs: TimeoutSchema,
  };

  server.registerTool("sim_projectiles", {
    title: "分页读取投射物",
    description: "按来源、目标、Tag、名称、附件单位和活动状态筛选当前 epoch 的投射物观察。",
    inputSchema: z.object(observationInput).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, timeoutMs, ...input }, request) => execute(async () => {
    const payload = SimulatorProjectilesPayloadSchema.parse(input);
    return sessionRequest(runtime, sessionId, "projectiles", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_effects", {
    title: "分页读取特效",
    description: "按来源、目标、Tag、名称、附件单位和活动状态筛选当前 epoch 的 Effect 观察。",
    inputSchema: z.object(observationInput).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, timeoutMs, ...input }, request) => execute(async () => {
    const payload = SimulatorEffectsPayloadSchema.parse(input);
    return sessionRequest(runtime, sessionId, "effects", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_team_tag", {
    title: "修改队伍全局标签",
    description: "为指定队伍增加、移除或设置一个全局标签。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      teamId: z.number().int().min(0).max(99),
      operation: TagOperationInputSchema,
      tag: TagNameInputSchema,
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, teamId, operation, tag, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "teamTag", teamId, operation, tag }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_unit_tag", {
    title: "修改单位本体标签",
    description: "为指定自定义单位增加、移除或设置一个仅应用于单位本体的 tags 标签。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      unitId: UnitIdSchema,
      operation: TagOperationInputSchema,
      tag: TagNameInputSchema,
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, unitId, operation, tag, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "unitTag", unitId, operation, tag }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_freeze_ai", {
    title: "冻结全局 AI",
    description: "冻结或解除冻结当前沙盒中的全部 AIController，等效 Advanced 沙盒的 Freeze AI。",
    inputSchema: z.object({
      sessionId: SessionIdSchema,
      frozen: z.boolean(),
      timeoutMs: TimeoutSchema,
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, frozen, timeoutMs }, request) => execute(
    () => mutationRequest(runtime, sessionId, { kind: "freezeAi", frozen }, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_query", {
    title: "查询仿真对象",
    description: "执行原版 LogicBoolean 查询，不修改世界。",
    inputSchema: z.object({ sessionId: SessionIdSchema, query: z.json(), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ sessionId, query, timeoutMs }, request) => execute(async () => {
    const payload = SimulatorQueryPayloadSchema.parse(query);
    return sessionRequest(runtime, sessionId, "query", payload, timeoutMs);
  }, request.mcpReq.signal));

  server.registerTool("sim_events", {
    title: "读取仿真事件",
    description: "按可靠游标分页读取语义事件；提供 clientId/reliable 时会更新服务端确认游标。",
    inputSchema: z.object({ sessionId: SessionIdSchema, events: EventsPayloadSchema, timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: SessionAnnotations,
  }, async ({ sessionId, events, timeoutMs }, request) => execute(
    () => sessionRequest(runtime, sessionId, "events", events, timeoutMs),
    request.mcpReq.signal,
  ));

  server.registerTool("sim_trace", {
    title: "读取仿真追踪与原版逻辑链",
    description: "trace.kind=logic 时 action=start/status/stop 控制跟踪，read 查看实时条件、原因与来源，run 提供 runId 离线读取。可选 unitId/actionId/fromTick/toTick/limit，读取可加 rootCauseId/offset。也支持 events、pathNodes。",
    inputSchema: z.object({ sessionId: SessionIdSchema.optional(), trace: z.json(), structuredOnly: z.boolean().optional(), timeoutMs: TimeoutSchema }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: SessionAnnotations,
  }, async ({ sessionId, trace, timeoutMs, structuredOnly }, request) => execute(async () => {
    if(trace && typeof trace==="object" && !Array.isArray(trace) && trace["kind"]==="logic" && ["read","run"].includes(String(trace["action"]))){
      const query=SimulatorLogicReadSchema.parse(trace);
      if((query.action==="read")!==!!sessionId)throw new Error("实时读取须指定 sessionId，离线回放只能指定 runId");
      if(!runtime.readLogic)throw new Error("当前运行环境不支持逻辑链读取");
      return runtime.readLogic(query,sessionId,timeoutMs);
    }
    if(!sessionId)throw new Error("实时追踪需要 sessionId");
    const payload = SimulatorTracePayloadSchema.parse(trace);
    return sessionRequest(runtime, sessionId, "trace", payload, timeoutMs);
  }, request.mcpReq.signal, structuredOnly));

  server.registerTool("sim_run_scenario", {
    title: "运行仿真场景",
    description: "在指定会话执行有界 .rwsim 场景；path 只能指向绑定项目内文件，scenario 可直接提供内联 JSON。",
    inputSchema: RunScenarioInputSchema,
    outputSchema: JsonOutputSchema,
    annotations: MutatingAnnotations,
  }, async ({ sessionId, path, scenario, timeoutMs, structuredOnly }, request) => execute(async () => {
    if (path === undefined && scenario && typeof scenario === "object" && ("fragments" in scenario || "stepSources" in scenario))
      throw new SimulatorScenarioError("scenario_fragment_invalid", "内联场景不能自填文件来源");
    const input = path === undefined ? scenario : await runtime.loadScenario(path);
    return runtime.runScenario(sessionId, SimulatorScenarioSchema.parse(input), timeoutMs, path);
  }, request.mcpReq.signal, structuredOnly));

  server.registerTool("sim_get_artifact", {
    title: "读取仿真产物",
    description: "分页读取 .rwmod/simulator/runs 内录制、日志或结果文件，返回 base64 数据，不允许路径逃逸。",
    inputSchema: z.object({
      path: ArtifactPathSchema,
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(MAX_ARTIFACT_BYTES).default(DEFAULT_ARTIFACT_BYTES),
    }).strict(),
    outputSchema: JsonOutputSchema,
    annotations: ReadOnlyAnnotations,
  }, async ({ path, offset, limit }, request) => execute(
    () => runtime.getArtifact(path, offset, limit),
    request.mcpReq.signal,
  ));

  if (options.allowUnsafeDev === true) {
    server.registerTool("sim_unsafe_invoke", {
      title: "执行 unsafe-dev JVM 操作",
      description: "在已使用 --unsafe-dev 启动的会话中执行任意 JVM 构造器、方法、字段和对象句柄操作。首次请求永久 taint，会关闭一致性证明；等同本机任意代码执行。",
      inputSchema: UnsafeInvokeInputSchema,
      outputSchema: JsonOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    }, async ({ sessionId, request: unsafeRequest, timeoutMs }, request) => execute(async () => {
      const payload = SimulatorUnsafePayloadSchema.parse(unsafeRequest);
      return runtime.executeUnsafe(sessionId, payload, { timeoutMs });
    }, request.mcpReq.signal));
  }

  return server;
}
