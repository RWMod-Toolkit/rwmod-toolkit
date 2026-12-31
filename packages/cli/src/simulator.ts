export { cleanupSimulatorRuns } from "./simulator-runs.js";
import { mapWithConcurrency, cleanupSimulatorRuns, publishRun, pinRun, scenarioState, writeJsonFile, importLocalSimulatorScenario, saveImportedScenario, latestScenarioRuns, scenarioId } from "./simulator-runs.js";
import { readJson, readRecipeMapping, resolveProjectArtifact, writeArtifact } from "./io.js";
import { captureSimulator, captureManifest, listCaptures } from "./simulator-capture.js";
import { recommendSimulatorRuns } from "./simulator-recommend.js";
import { batchEvidence, compareRuns, openingReport, readRun } from "./simulator-evidence.js";
import { existsSync, createReadStream } from "node:fs";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  balanceSimulator, breakSimulator, profileSimulator, replaySimulator,
  inspectSimulator, queueSimulatorAction, untilSimulator, waitSimulatorStep,
  simulatorAudio, saveSimulatorBatch, readSimulatorBatch, simulatorProjection,
  initializeProjectConfig,
  findAppliedChangeTransaction,
  prepareSimulatorSession,
  resolveSimulatorSources,
  readSimulatorInputs,
  refreshSimulatorSession,
  syncSimulatorSessions,
  cleanSimulatorInputs,
  resolveWritableInsideRoot,
  loadSimulatorScenarioFile,
  materializeSimulatorCandidate,
  writeSimulatorScenarioEvidence,
  summarizeSimulatorScenarioEvidence,
  simulatorScenarioFailureEvidence,
  resolveSimulatorMap,
  compareSimulatorScenarioResults,
  computeChangePlanHash,
  defaultSimulatorLocalConfigPath,
  getSimulatorLocalStatus,
  listSimulatorSessions,
  linkSimulatorHome,
  linkSimulatorSource,
  loadSimulatorLocalConfig,
  loadProjectConfig,
  openSimulatorSession,
  readSimulatorLogic,
  parseSimulatorConsistencyProofStatus,
  readSimulatorSession,
  readSimulatorSessionSummary,
  SimulatorStartupError,
  type SimulatorOperationResult,
  runSimulatorScenario,
  scanProject,
  scanProjectIdentity,
  SimulatorScenarioError,
  startSimulatorGui,
  startSimulatorSession,
} from "@rwmod/core";
import {
  RelativePathSchema,
  ProjectConfigSchema,
  SIMULATOR_RECORD_ID_HELP,
  SimulatorMutationPayloadSchema,
  SimulatorEffectsPayloadSchema,
  SimulatorEventsPayloadSchema,
  SimulatorLogicReadSchema,
  SimulatorLogicTraceSchema,
  SimulatorControlPayloadSchema,
  SimulatorQueryPayloadSchema,
  SimulatorProjectilesPayloadSchema,
  SimulatorAiDifficultySchema,
  SimulatorScenarioSchema,
  SimulatorTickMetricsPayloadSchema,
  SimulatorSpawnPayloadSchema,
  SimulatorUnitRuntimePayloadSchema,
  SimulatorUnitPayloadSchema,
  SimulatorUnitsPayloadSchema,
  SimulatorActionsPayloadSchema,
  SimulatorGuiPayloadSchema,
  ChangePlanSchema,
  SIMULATOR_RUN_RECORD_VERSION,
  SimulatorScenarioRunRecordSchema,
  SimulatorScenarioLoadFailureRecordSchema,
  type JsonValue,
  type SimulatorScenario,
} from "@rwmod/schema";
import {
  CliUsageError,
  assertNoUnknownOptions,
  integerOption,
  option,
  optionValues,
  requiredOption,
  type ParsedArguments,
} from "./args.js";

function localConfigPath(arguments_: ParsedArguments): string {
  return resolve(option(arguments_, "local-config") ?? defaultSimulatorLocalConfigPath());
}

function localStatusSummary(input: unknown): unknown {
  const status = input as {
    readonly configPath?: unknown;
    readonly simulatorHome?: unknown;
    readonly simulatorHomeExists?: unknown;
    readonly component?: unknown;
    readonly sources?: readonly { readonly exists?: unknown }[];
  };
  const sources = Array.isArray(status.sources) ? status.sources : [];
  return {
    configPath: status.configPath,
    simulatorHome: status.simulatorHome,
    component: status.component,
    simulatorHomeExists: status.simulatorHomeExists === true,
    sourceCount: sources.length,
    missingSourceCount: sources.filter((source) => source.exists !== true).length,
  };
}

function requirePositionals(arguments_: ParsedArguments, count: number, usage: string): readonly string[] {
  if (arguments_.positionals.length !== count) throw new CliUsageError(usage);
  return arguments_.positionals;
}

function requireAtLeastPositionals(arguments_: ParsedArguments, count: number, usage: string): readonly string[] {
  if (arguments_.positionals.length < count) throw new CliUsageError(usage);
  return arguments_.positionals;
}

function finitePositional(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new CliUsageError(`${name} 必须是有限数值`);
  return parsed;
}

function integerPositional(value: string | undefined, name: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(`${name} 必须是 ${min}..${max} 的整数`);
  }
  return parsed;
}

function memoryValue(value: string | undefined): JsonValue {
  if (value === undefined) throw new CliUsageError("Memory 写操作必须提供值");
  if (value === "null") return null;
  if (value.startsWith("[")) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!Array.isArray(parsed)) throw new Error("not_array");
      return parsed as JsonValue;
    } catch (error) {
      throw new CliUsageError("Memory 数组值必须是合法 JSON 数组", { cause: error });
    }
  }
  return value;
}

function requiredFiniteOption(arguments_: ParsedArguments, name: string): number {
  const value = Number(requiredOption(arguments_, name));
  if (!Number.isFinite(value)) throw new CliUsageError(`--${name} 必须是有限数值`);
  return value;
}

function optionalBooleanOption(arguments_: ParsedArguments, name: string): boolean | undefined {
  const value = option(arguments_, name);
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false") throw new CliUsageError(`--${name} 必须是 true 或 false`);
  return value === "true";
}

function integerOptionValues(arguments_: ParsedArguments, name: string, min: number, max: number): number[] {
  return optionValues(arguments_, name).map((value) => integerPositional(value, `--${name}`, min, max));
}

async function targetSimulatorSession(arguments_: ParsedArguments) {
  const project = resolve(option(arguments_, "project") ?? process.cwd());
  const requested = option(arguments_, "session");
  if (requested !== undefined) return readSimulatorSession(project, requested);
  const running = (await listSimulatorSessions(project, false)).filter(
    (session) => session.running && session.compatible,
  );
  if (running.length !== 1) {
    throw new CliUsageError("无法唯一确定活动会话，请提供 --session");
  }
  return readSimulatorSession(project, running[0]?.sessionId ?? "");
}

async function sendMutation(arguments_: ParsedArguments, payload: unknown): Promise<unknown> {
  const parsed = SimulatorMutationPayloadSchema.parse(payload);
  return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("mutate", parsed, {
    timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
  });
}

async function simulatorToolkitProvenance() {
  const hash = createHash("sha256");
  const req = createRequire(import.meta.url);
  const resolvePkgDir = (id: string, baseReq = req): string => {
    if (typeof import.meta.resolve === "function") {
      try { return dirname(fileURLToPath(import.meta.resolve(id))); } catch { /* 回退到 node_modules 路径解析 */ }
    }
    const found = baseReq.resolve.paths(id)
      ?.map((path) => join(path, ...id.split("/"), "dist"))
      .find((path) => existsSync(join(path, "index.js")));
    if (found === undefined) throw new Error(`无法标识实际加载的包构建：${id}`);
    return found;
  };
  const coreDir = resolvePkgDir("@rwmod/core");
  const parser = resolvePkgDir("@rwmod/parser", createRequire(join(coreDir, "index.js")));
  const packages = [
    ["@rwmod/cli", dirname(fileURLToPath(import.meta.url))],
    ["@rwmod/parser", parser],
    ...["schema", "core", "kb", "mcp"].map((name) => {
      const id = `@rwmod/${name}`;
      return [id, resolvePkgDir(id)] as const;
    }),
  ] as const;
  for (const [id, root] of packages) {
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && /\.(?:js|ts|json)$/u.test(entry.name) && !/\.(?:test|d)\.[jt]s$/u.test(entry.name))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort();
    hash.update(`${id}\0`);
    hash.update(await readFile(join(root, "..", "package.json")));
    for (const path of files) {
      const content = await readFile(join(root, path));
      hash.update(`\0${path}\0${content.length}\0`);
      hash.update(content);
    }
  }
  return { source: process.env["RWMOD_TOOLKIT_SOURCE"] ?? "workspace", buildHash: hash.digest("hex") };
}

async function loadSimulatorRunPlan(
  projectRoot: string,
  projectId: string,
  projectHash: string,
  requestedPath: string | undefined,
): Promise<{
  readonly planId: string;
  readonly planHash: string;
  readonly baseProjectHash: string;
  readonly transactionId: string;
  readonly afterProjectHash: string;
} | null> {
  if (requestedPath === undefined) return null;
  const candidate = isAbsolute(requestedPath)
    ? resolve(requestedPath)
    : resolve(projectRoot, requestedPath);
  const path = await realpath(candidate);
  const child = relative(resolve(projectRoot), path);
  if (child.length === 0 || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new CliUsageError("--plan 必须位于模组根目录内");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new CliUsageError(`ChangePlan 不是有效 JSON：${path}`);
    throw error;
  }
  const plan = ChangePlanSchema.parse(parsed);
  if (plan.projectId !== projectId) {
    throw new CliUsageError(`ChangePlan projectId 与当前项目不一致：${plan.projectId}`);
  }
  if (computeChangePlanHash(plan) !== plan.planHash) {
    throw new CliUsageError("ChangePlan 哈希无效，拒绝关联仿真记录");
  }
  const transaction = await findAppliedChangeTransaction(projectRoot, plan.planHash, projectHash);
  if (transaction === undefined || transaction.beforeProjectHash !== plan.baseProjectHash) {
    throw new CliUsageError("找不到当前项目哈希对应的成功 ChangePlan 事务，计划可能未应用、已回滚或项目内容已变化");
  }
  return { planId: plan.planId, planHash: plan.planHash, baseProjectHash: plan.baseProjectHash,
    transactionId: transaction.transactionId, afterProjectHash: transaction.afterProjectHash };
}

async function waitForSimulatorStop(project: string, sessionId: string, timeoutMs: number, exit: () => number | null | undefined): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const session = await readSimulatorSessionSummary(project, sessionId);
    const code = exit();
    if (code !== undefined && code !== 0) throw new SimulatorScenarioError("simulator_exit_failed", `仿真器异常退出：${code ?? "signal"}`);
    if (!session?.running && code === 0) return;
    if (Date.now() >= deadline) {
      throw new SimulatorScenarioError("simulator_stop_timeout", `等待仿真会话停止超时：${sessionId}`);
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
}

function briefError(error: { code: string; details?: unknown }) {
  const details = error.details as Record<string, unknown> | null;
  const remote = details?.["remoteCode"];
  return { code: typeof remote === "string" ? remote : error.code, stepPath: details?.["stepPath"], source: details?.["source"] };
}

function errorRecord(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly stack: string | null;
  readonly details: JsonValue | null;
} {
  return {
    code: error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "scenario_run_failed",
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? (error.stack ?? null) : null,
    details: error instanceof SimulatorScenarioError && typeof error.details === "object" && error.details !== null && !Array.isArray(error.details)
      && error.details["evidence"] !== undefined
      ? Object.fromEntries(Object.entries(error.details).filter(([key]) => key !== "evidence" && key !== "assertions"))
      : error instanceof SimulatorScenarioError ? (error.details ?? null)
        : error instanceof Error && "details" in error && error.details != null ? JSON.parse(JSON.stringify(error.details)) as JsonValue : null,
  };
}

export async function runSimulatorCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
  stderr: (text: string) => void = text => process.stderr.write(text),
): Promise<unknown> {
  if (subcommand === "id-domains") {
    assertNoUnknownOptions(arguments_, []);
    requirePositionals(arguments_, 0, "sim id-domains 不接受位置参数");
    return SIMULATOR_RECORD_ID_HELP;
  }

  if (subcommand === "init") {
    assertNoUnknownOptions(arguments_, ["project", "id", "local-config"]);
    requirePositionals(arguments_, 0, "sim init 不接受位置参数");
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const initialized = await initializeProjectConfig(project, option(arguments_, "id"));
    const { configPath, initialized: created } = initialized;
    let config = initialized.config;
    config = ProjectConfigSchema.parse({
      ...config,
      simulator: {
        ...config.simulator,
        mods: config.projectType === "mapBundle" || config.simulator.mods.some((mod) => mod.id === config.projectId)
          ? config.simulator.mods
          : [...config.simulator.mods, { id: config.projectId, enabled: true }],
      },
    });
    await writeJsonFile(configPath, config);
    const modRoot = initialized.root;
    await mkdir(modRoot, { recursive: true });
    const source = config.projectType === "mapBundle"
      ? null
      : await linkSimulatorSource(initialized.projectRoot, config.projectId, localConfigPath(arguments_));
    const simulatorRoot = join(modRoot, ".rwmod", "simulator");
    const sessionsDirectory = join(simulatorRoot, "sessions");
    const runsDirectory = join(simulatorRoot, "runs");
    await Promise.all([
      mkdir(sessionsDirectory, { recursive: true }),
      mkdir(runsDirectory, { recursive: true }),
    ]);
    return {
      configPath,
      projectId: config.projectId,
      created,
      simulator: config.simulator,
      source,
      sessionsDirectory,
      runsDirectory,
    };
  }

  if (subcommand === "link") {
    assertNoUnknownOptions(arguments_, ["local-config"]);
    const configPath = localConfigPath(arguments_);
    const [directory] = requirePositionals(arguments_, 1, "sim link 必须提供仿真器目录");
    const config = await linkSimulatorHome(directory ?? "", configPath);
    return { configPath, simulatorHome: config.simulatorHome, simulatorSource: config.simulatorSource };
  }

  if (subcommand === "source-link") {
    assertNoUnknownOptions(arguments_, ["local-config", "dependency-id"]);
    const configPath = localConfigPath(arguments_);
    const [source] = requirePositionals(
      arguments_,
      1,
      "sim source-link 必须提供源码项目、工作目录或归档路径",
    );
    const linked = await linkSimulatorSource(source ?? "", option(arguments_, "dependency-id"), configPath);
    return {
      configPath,
      dependencyId: linked.dependencyId,
      kind: linked.kind,
      path: linked.path,
      readOnly: linked.readOnly,
    };
  }

  if (subcommand === "status") {
    assertNoUnknownOptions(arguments_, ["local-config", "project", "session", "timeout-ms"]);
    requirePositionals(arguments_, 0, "sim status 不接受位置参数");
    const local = await getSimulatorLocalStatus(localConfigPath(arguments_));
    const project = option(arguments_, "project");
    const sessionId = option(arguments_, "session");
    if (sessionId !== undefined) {
      const registration = await readSimulatorSession(resolve(project ?? process.cwd()), sessionId);
      return {
        local: localStatusSummary(local),
        toolkit: await simulatorToolkitProvenance(),
        engineBuildHash: registration.engineBuildHash,
        sessionId: registration.sessionId,
        status: await openSimulatorSession(registration).execute("status", {}, {
          timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
        }),
      };
    }
    if (option(arguments_, "timeout-ms") !== undefined) {
      throw new CliUsageError("--timeout-ms 必须与 --session 一起使用");
    }
    return project === undefined
      ? local
      : { toolkit: await simulatorToolkitProvenance(), local: localStatusSummary(local), sessions: await listSimulatorSessions(resolve(project)) };
  }

  if (subcommand === "list") {
    assertNoUnknownOptions(arguments_, ["project"]);
    requirePositionals(arguments_, 0, "sim list 不接受位置参数");
    return { sessions: await listSimulatorSessions(resolve(option(arguments_, "project") ?? process.cwd())) };
  }

  if (subcommand === "stop") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"], ["all"]);
    requirePositionals(arguments_, 0, "sim stop 不接受位置参数");
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const timeoutMs = integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 });
    const selected = option(arguments_, "session");
    const all = arguments_.flags.has("all");
    if (all && selected !== undefined) throw new CliUsageError("--all 与 --session 不能同时使用");
    const sessions = selected === undefined ? (await listSimulatorSessions(project, false)).filter(
      (session) => session.running && session.compatible,
    ) : [];
    const ids = all
      ? sessions.map((session) => session.sessionId)
      : selected === undefined
        ? sessions.length === 1
          ? [sessions[0]?.sessionId ?? ""]
          : []
        : [selected];
    if (ids.length === 0) {
      throw new CliUsageError("无法唯一确定活动会话，请提供 --session 或 --all");
    }
    const stopped: unknown[] = [];
    for (const sessionId of ids) {
      const registration = await readSimulatorSession(project, sessionId);
      stopped.push({
        sessionId,
        result: await openSimulatorSession(registration).execute("control", { action: "stop" }, { timeoutMs }),
      });
    }
    await cleanSimulatorInputs((await loadProjectConfig(project)).root);
    return { stopped };
  }

  if (subcommand === "start") {
    assertNoUnknownOptions(
      arguments_,
      ["project", "local-config", "map", "seed", "timeout-ms", "event-limit-bytes", "ai-difficulty", "no-nukes"],
      ["start-paused", "unsafe-dev"],
    );
    requirePositionals(arguments_, 0, "sim start 不接受位置参数");
    const seedInput = option(arguments_, "seed");
    const seed = seedInput === undefined
      ? undefined
      : integerOption(arguments_, "seed", 1, { min: -2_147_483_648, max: 2_147_483_647 });
    const map = option(arguments_, "map");
    const eventLimitBytes = option(arguments_, "event-limit-bytes") === undefined
      ? undefined
      : integerOption(arguments_, "event-limit-bytes", 67_108_864, { min: 1_024, max: 1_073_741_824 });
    const aiDifficulty = SimulatorAiDifficultySchema.optional().parse(option(arguments_, "ai-difficulty"));
    const noNukes = optionalBooleanOption(arguments_, "no-nukes");
    return startSimulatorSession(resolve(option(arguments_, "project") ?? process.cwd()), {
      localConfigPath: localConfigPath(arguments_),
      ...(map === undefined ? {} : { map }),
      ...(seed === undefined ? {} : { seed }),
      ...(eventLimitBytes === undefined ? {} : { eventLimitBytes }),
      ...(aiDifficulty === undefined ? {} : { aiDifficulty }),
      ...(noNukes === undefined ? {} : { noNukes }),
      timeoutMs: integerOption(arguments_, "timeout-ms", 10_000, { min: 1_000, max: 300_000 }),
      startPaused: arguments_.flags.has("start-paused"),
      unsafeDev: arguments_.flags.has("unsafe-dev"),
    });
  }

  if (subcommand === "gui") {
    assertNoUnknownOptions(arguments_, ["project", "local-config", "mod", "map", "seed", "width", "height", "timeout-ms", "ai-difficulty", "no-nukes"], ["start-paused"]);
    requirePositionals(arguments_, 0, "sim gui 不接受位置参数");
    const modIds = optionValues(arguments_, "mod");
    const seed = option(arguments_, "seed") === undefined
      ? undefined
      : integerOption(arguments_, "seed", 1, { min: -2_147_483_648, max: 2_147_483_647 });
    const aiDifficulty = SimulatorAiDifficultySchema.optional().parse(option(arguments_, "ai-difficulty"));
    const noNukes = optionalBooleanOption(arguments_, "no-nukes");
    return startSimulatorGui(resolve(option(arguments_, "project") ?? process.cwd()), {
      localConfigPath: localConfigPath(arguments_),
      ...(modIds.length === 0 ? {} : { modIds }),
      ...(seed === undefined ? {} : { seed }),
      ...(option(arguments_, "map") === undefined ? {} : { map: option(arguments_, "map")! }),
      ...(aiDifficulty === undefined ? {} : { aiDifficulty }),
      ...(noNukes === undefined ? {} : { noNukes }),
      startPaused: arguments_.flags.has("start-paused"),
      width: integerOption(arguments_, "width", 1280, { min: 640, max: 7680 }),
      height: integerOption(arguments_, "height", 720, { min: 480, max: 4320 }),
      timeoutMs: integerOption(arguments_, "timeout-ms", 30_000, { min: 500, max: 120_000 }),
    });
  }

  if (subcommand === "audio") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms", "from-tick", "to-tick", "limit", "select"]);
    const [action] = requirePositionals(arguments_, 1, "sim audio <start|status|read|stop|export>");
    if (optionValues(arguments_, "select").length && !["read", "status"].includes(action!))
      throw new CliUsageError("--select 仅供音频只读操作");
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const { result } = await simulatorAudio(root, openSimulatorSession(await targetSimulatorSession(arguments_)), {
      action,
      ...(option(arguments_, "from-tick") !== undefined && { fromTick: Number(option(arguments_, "from-tick")) }),
      ...(option(arguments_, "to-tick") !== undefined && { toTick: Number(option(arguments_, "to-tick")) }),
      ...(option(arguments_, "limit") !== undefined && { limit: Number(option(arguments_, "limit")) }),
    }, integerOption(arguments_, "timeout-ms", 8000, { min: 100, max: 60000 }));
    return simulatorProjection(result, optionValues(arguments_, "select"));
  }

  if (subcommand === "inspect" || subcommand === "queue-action") {
    const inspect = subcommand === "inspect";
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms", "type", "team", "tag", "host", "slot",
      ...(inspect ? ["resource", "memory", "select"] : ["action-section"])], inspect ? [] : ["cancel"]);
    const tags = optionValues(arguments_, "tag");
    const actionSection = option(arguments_, "action-section");
    const args = [...arguments_.positionals];
    const actionId = !inspect && actionSection === undefined ? args.pop() : undefined;
    if (args.length > 1 || (!inspect && !actionId && !actionSection)) throw new CliUsageError("请提供单位 ID 或选择器，排队时指定 actionId 或 --action-section");
    const selector = { unitId: args[0], unitType: option(arguments_, "type"),
      teamId: option(arguments_, "team") === undefined ? undefined : integerOption(arguments_, "team", 0, { min: -1, max: 99 }),
      tags: tags.length ? [...tags] : undefined, hostId: option(arguments_, "host"), slot: option(arguments_, "slot") };
    const session = openSimulatorSession(await targetSimulatorSession(arguments_));
    const timeoutMs = integerOption(arguments_, "timeout-ms", 5000, { min: 100, max: 60000 });
    return inspect ? simulatorProjection(await inspectSimulator(session, selector, optionValues(arguments_, "resource"), optionValues(arguments_, "memory"), timeoutMs), optionValues(arguments_, "select"))
      : queueSimulatorAction(session, { selector, actionId, actionSection, operation: arguments_.flags.has("cancel") ? "cancel" : "enqueue", timeoutMs });
  }

  if (subcommand === "until" || (subcommand === "control" && ["step", "wait"].includes(arguments_.positionals[0] ?? ""))) {
    const until = subcommand === "until";
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms", "wait-timeout-ms", "epoch", ...(until ? ["deadline-tick"] : [])],
      until ? [] : ["wait", "rendered"]);
    const options = {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5000, { min: 100, max: 60000 }),
      waitTimeoutMs: integerOption(arguments_, "wait-timeout-ms", 30000, { min: 1, max: 3600000 }),
      epoch: option(arguments_, "epoch") === undefined ? undefined : integerOption(arguments_, "epoch", 0, { min: 0, max: 2147483647 }),
    };
    const session = openSimulatorSession(await targetSimulatorSession(arguments_));
    if (until) {
      const [path] = requirePositionals(arguments_, 1, "sim until <condition.json> --deadline-tick N");
      return untilSimulator(session, await readJson(path!), integerOption(arguments_, "deadline-tick", -1, { min: 0, max: 2147483647 }), options);
    }
    const [action, n] = arguments_.positionals;
    const rendered = arguments_.flags.has("rendered");
    if (arguments_.positionals.length > 2) throw new CliUsageError("sim control step [count] 或 wait <tick>");
    if (action === "wait") {
      if (!option(arguments_, "session")) throw new CliUsageError("续等必须用 --session 指定原会话");
      if (!Number.isSafeInteger(Number(n)) || Number(n) < 0 || options.epoch === undefined) throw new CliUsageError("续等需要目标 Tick 和 --epoch");
      return waitSimulatorStep(session, { ...options, rendered, targetTick: Number(n) });
    }
    const step = SimulatorControlPayloadSchema.parse({ action, count: Number(n ?? 1) });
    if (step.action !== "step") throw new CliUsageError("步进参数无效");
    return rendered || arguments_.flags.has("wait") || options.epoch !== undefined || option(arguments_, "wait-timeout-ms") !== undefined
      ? waitSimulatorStep(session, { ...options, rendered, count: step.count })
      : session.execute("control", step, { timeoutMs: options.timeoutMs });
  }

  if (subcommand === "control" || subcommand === "state" || subcommand === "query") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const session = openSimulatorSession(await targetSimulatorSession(arguments_));
    const timeoutMs = integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 });
    if (subcommand === "state") {
      requirePositionals(arguments_, 0, "sim state 不接受位置参数");
      return session.execute("state", {}, { timeoutMs });
    }
    if (subcommand === "query") {
      const [unitId, expression] = requirePositionals(arguments_, 2, "sim query <unitId> <LogicBoolean>");
      return session.execute("query", SimulatorQueryPayloadSchema.parse({ kind: "logicBoolean", unitId, expression }), { timeoutMs });
    }
    const [action, count] = arguments_.positionals;
    if (arguments_.positionals.length !== (action === "fastForward" || action === "step" && count !== undefined ? 2 : 1)) throw new CliUsageError("sim control <pause|resume|step|stop|fastForward|restoreSpeed> [步数或档位]");
    return session.execute("control", SimulatorControlPayloadSchema.parse({ action, ...(action === "fastForward" ? { speed: Number(count) } : count === undefined ? {} : { count: Number(count) }) }), { timeoutMs });
  }

  if (subcommand === "spawn") {
    assertNoUnknownOptions(arguments_, ["project", "session", "team", "x", "y", "direction", "timeout-ms"]);
    const [unitType] = requirePositionals(arguments_, 1, "sim spawn 必须提供一个单位类型");
    const direction = option(arguments_, "direction");
    const payload = SimulatorSpawnPayloadSchema.parse({
      unitType,
      teamId: integerOption(arguments_, "team", 0, { min: 0, max: 99 }),
      x: requiredFiniteOption(arguments_, "x"),
      y: requiredFiniteOption(arguments_, "y"),
      ...(direction === undefined ? {} : { direction: requiredFiniteOption(arguments_, "direction") }),
    });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("spawn", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "unit") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim unit 必须提供一个单位 ID");
    const payload = SimulatorUnitPayloadSchema.parse({ unitId });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("unit", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (["profile", "break", "balance", "replay"].includes(subcommand ?? "")) {
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const text = (key: string) => option(arguments_, key);
    const numeric = (key: string) => text(key) === undefined ? undefined : requiredFiniteOption(arguments_, key);
    for (const [key, values] of arguments_.options) {
      if (values.length !== 1 || !values[0]?.trim()) throw new CliUsageError("--" + key + " 需要一个非空值");
    }
    if (subcommand === "replay") {
      assertNoUnknownOptions(arguments_, ["project", "against", "from-tick", "to-tick", "epoch", "limit", "offset"], ["html"]);
      const [runId] = requirePositionals(arguments_, 1, "sim replay <录制名> [--against <录制名>]");
      return replaySimulator(project, { runId, html: arguments_.flags.has("html"), against: text("against"), fromTick: numeric("from-tick"),
        toTick: numeric("to-tick"), epoch: numeric("epoch"), limit: numeric("limit"), offset: numeric("offset") });
    }
    requirePositionals(arguments_, 0, "sim " + subcommand + " 不接受位置参数");
    const timeout = integerOption(arguments_, "timeout-ms", 60000, { min: 1000, max: 3600000 });
    const common = ["project", "timeout-ms", "ticks"];
    const ticks = numeric("ticks");
    if (subcommand === "balance") {
      assertNoUnknownOptions(arguments_, [...common, "local-config", "map", "seed", "left", "right", "rounds", "x", "y", "distance"], ["record"]);
      return balanceSimulator(project, localConfigPath(arguments_), {
        ticks, left: requiredOption(arguments_, "left"), right: requiredOption(arguments_, "right"),
        rounds: numeric("rounds"), x: numeric("x"), y: numeric("y"), distance: numeric("distance"),
        seed: numeric("seed"), map: text("map"), record: arguments_.flags.has("record"),
      }, timeout);
    }
    common.push("session", "unit-id");
    const unitId = text("unit-id");
    if (subcommand === "profile") {
      assertNoUnknownOptions(arguments_, [...common, "limit"]);
      return profileSimulator(openSimulatorSession(await targetSimulatorSession(arguments_)), { ticks, unitId, limit: numeric("limit") }, timeout);
    }
    assertNoUnknownOptions(arguments_, [...common, "action", "event", "resource"], ["death"]);
    return breakSimulator(openSimulatorSession(await targetSimulatorSession(arguments_)), {
      ticks, unitId, death: arguments_.flags.has("death") || undefined, action: text("action"), event: text("event"), resource: text("resource"),
    }, timeout);
  }

  if (subcommand === "capture-list") {
    assertNoUnknownOptions(arguments_, ["project", "limit", "offset"]);
    requirePositionals(arguments_, 0, "sim capture-list 不接受位置参数");
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    return listCaptures(root, arguments_);
  }

  if (subcommand === "capture-compare") {
    assertNoUnknownOptions(arguments_, ["project", "region", "output", "timeout-ms"]);
    const names = requirePositionals(arguments_, 2, "sim capture-compare <采集 ID 或清单 A> <采集 ID 或清单 B>");
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const paths = names.map(name => {
      const manifest = captureManifest(name);
      if (manifest) return manifest;
      if (!/[\\/]manifest\.json$/u.test(name)) throw new CliUsageError("请提供 sim capture 返回的采集 ID 或 manifest.json 路径");
      return isAbsolute(name) ? relative(root, name) : name;
    });
    const { runVisualProjectCommand } = await import("./visual.js");
    const options = new Map(arguments_.options).set("path", [paths[0]!]).set("preview", [paths[1]!]);
    const result = await runVisualProjectCommand({ ...arguments_, options, positionals: ["frame-compare"] }) as {
      data: Record<string, unknown>; warnings: string[]; artifacts: unknown[];
    };
    return { ...result.data, warnings: result.warnings, artifacts: result.artifacts };
  }

  if (subcommand === "capture") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms", "wait-timeout-ms", "offsets", "unit-id",
      "deadline-tick", "projectile", "effect", "condition", "action-section"]);
    requirePositionals(arguments_, 0, "sim capture 不接受位置参数");
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    return captureSimulator(root, openSimulatorSession(await targetSimulatorSession(arguments_)), arguments_);
  }

  if (subcommand === "screenshot" || subcommand === "click" || subcommand === "scroll") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [x, y, steps] = requirePositionals(arguments_, subcommand === "screenshot" ? 0 : subcommand === "click" ? 2 : 3,
      "sim screenshot 无位置参数，click 需要 x y，scroll 需要 x y 步数");
    const payload = SimulatorGuiPayloadSchema.parse(subcommand === "screenshot" ? { action: subcommand } : {
      action: subcommand, x: Number(x), y: Number(y), ...(steps === undefined ? {} : { steps: Number(steps) }),
    });
    const session = await targetSimulatorSession(arguments_);
    const result = await openSimulatorSession(session).execute("gui", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 8_000, { min: 100, max: 60_000 }),
    });
    if (result.action !== "screenshot") return result;
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const path = await resolveWritableInsideRoot(root, ".rwmod/simulator/screenshots/" + randomUUID() + ".png");
    await writeArtifact(path, Buffer.from(result.png, "base64"));
    return { action: result.action, width: result.width, height: result.height, path, frame: result.frame,
      sessionId: session.sessionId, projectHash: session.projectHash, engineBuildHash: session.engineBuildHash };
  }

  if (subcommand === "units") {
    assertNoUnknownOptions(arguments_, [
      "project", "session", "id", "record-id", "name", "type", "tag", "team",
      "alive", "selected", "custom", "offset", "limit", "timeout-ms",
    ]);
    requirePositionals(arguments_, 0, "sim units 不接受位置参数");
    const unitIds = optionValues(arguments_, "id");
    const recordIds = optionValues(arguments_, "record-id");
    const names = optionValues(arguments_, "name");
    const types = optionValues(arguments_, "type");
    const tags = optionValues(arguments_, "tag");
    const teamIds = integerOptionValues(arguments_, "team", -1, 99);
    const alive = optionalBooleanOption(arguments_, "alive");
    const selected = optionalBooleanOption(arguments_, "selected");
    const custom = optionalBooleanOption(arguments_, "custom");
    const payload = SimulatorUnitsPayloadSchema.parse({
      ...(option(arguments_, "offset") === undefined ? {} : { offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }) }),
      ...(unitIds.length === 0 ? {} : { unitIds }),
      ...(recordIds.length === 0 ? {} : { recordIds }),
      ...(names.length === 0 ? {} : { names }),
      ...(types.length === 0 ? {} : { types }),
      ...(tags.length === 0 ? {} : { tags }),
      ...(teamIds.length === 0 ? {} : { teamIds }),
      ...(alive === undefined ? {} : { alive }),
      ...(selected === undefined ? {} : { selected }),
      ...(custom === undefined ? {} : { custom }),
      limit: integerOption(arguments_, "limit", 100, { min: 1, max: 10_000 }),
    });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("units", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "unit-actions") {
    assertNoUnknownOptions(arguments_, ["project", "session", "offset", "limit", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim unit-actions 必须提供一个单位 ID");
    const payload = SimulatorActionsPayloadSchema.parse({
      unitId,
      ...(option(arguments_, "offset") === undefined ? {} : { offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }) }),
      ...(option(arguments_, "limit") === undefined ? {} : { limit: integerOption(arguments_, "limit", 100, { min: 1, max: 10_000 }) }),
    });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("unit_actions", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "unit-runtime") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim unit-runtime 必须提供一个单位 ID");
    const payload = SimulatorUnitRuntimePayloadSchema.parse({ unitId });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("unit_runtime", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "projectiles" || subcommand === "effects") {
    assertNoUnknownOptions(arguments_, [
      "project", "session", "cursor", "limit", "record-id", "source", "target", "tag", "name", "attached", "active", "timeout-ms",
    ]);
    requirePositionals(arguments_, 0, `sim ${subcommand} 不接受位置参数`);
    const input = {
      cursor: integerOption(arguments_, "cursor", 0, { min: 0, max: 2_147_483_647 }),
      limit: integerOption(arguments_, "limit", 100, { min: 1, max: 1_000 }),
      ...(option(arguments_, "record-id") === undefined ? {} : { recordId: option(arguments_, "record-id") }),
      ...(option(arguments_, "source") === undefined ? {} : { sourceUnitId: option(arguments_, "source") }),
      ...(option(arguments_, "target") === undefined ? {} : { targetUnitId: option(arguments_, "target") }),
      ...(option(arguments_, "tag") === undefined ? {} : { tag: option(arguments_, "tag") }),
      ...(option(arguments_, "name") === undefined ? {} : { name: option(arguments_, "name") }),
      ...(option(arguments_, "attached") === undefined ? {} : { attachedUnitId: option(arguments_, "attached") }),
      ...(optionalBooleanOption(arguments_, "active") === undefined
        ? {} : { active: optionalBooleanOption(arguments_, "active") }),
    };
    const timeoutMs = integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 });
    if (subcommand === "projectiles") {
      const payload = SimulatorProjectilesPayloadSchema.parse(input);
      return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("projectiles", payload, { timeoutMs });
    }
    const payload = SimulatorEffectsPayloadSchema.parse(input);
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("effects", payload, { timeoutMs });
  }

  if (subcommand === "trace") {
    const action = arguments_.positionals[0];
    const read = action === "read" || action === "run";
    const offline=action==="run";
    const fields=["unit-id","action-id","from-tick","to-tick","limit"];
    assertNoUnknownOptions(arguments_,["project",...(offline?[]:["session","timeout-ms"]),
      ...(read||action==="start"?fields:[]),...(read?["root-cause-id","offset"]:[])]);
    requirePositionals(arguments_,offline?2:1,"sim trace start|status|stop|read|run <run-*.json>");
    const num=(name:string)=>option(arguments_,name)===undefined?undefined:integerOption(arguments_,name,0,{min:0,max:2147483647});
    const input={kind:"logic",action,unitId:option(arguments_,"unit-id"),actionId:option(arguments_,"action-id"),
      fromTick:num("from-tick"),toTick:num("to-tick"),limit:num("limit")};
    const timeoutMs=integerOption(arguments_,"timeout-ms",5000,{min:100,max:60000});
    if(read){
      const query=SimulatorLogicReadSchema.parse({...input,runId:arguments_.positionals[1],rootCauseId:option(arguments_,"root-cause-id"),offset:num("offset")});
      return readSimulatorLogic(resolve(option(arguments_,"project")??process.cwd()),query,
        offline?undefined:openSimulatorSession(await targetSimulatorSession(arguments_)),timeoutMs);
    }
    const payload=SimulatorLogicTraceSchema.parse(Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined)));
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("trace",payload,{timeoutMs});
  }

  if (subcommand === "events") {
    assertNoUnknownOptions(arguments_, [
      "project", "session", "cursor", "limit", "record-id", "event-type", "phase", "actor", "target", "from-tick", "to-tick", "timeout-ms",
    ]);
    requirePositionals(arguments_, 0, "sim events 不接受位置参数");
    const eventTypes = optionValues(arguments_, "event-type");
    const recordIds = optionValues(arguments_, "record-id");
    const phases = optionValues(arguments_, "phase");
    const actorIds = optionValues(arguments_, "actor");
    const targetIds = optionValues(arguments_, "target");
    const fromTick = option(arguments_, "from-tick");
    const toTick = option(arguments_, "to-tick");
    const payload = SimulatorEventsPayloadSchema.parse({
      ...(option(arguments_, "cursor") === undefined ? {} : { cursor: integerOption(arguments_, "cursor", 0, { min: 0, max: Number.MAX_SAFE_INTEGER }) }),
      limit: integerOption(arguments_, "limit", 100, { min: 1, max: 1_000 }),
      ...(recordIds.length === 0 ? {} : { recordIds }),
      ...(eventTypes.length === 0 ? {} : { eventTypes }),
      ...(phases.length === 0 ? {} : { phases }),
      ...(actorIds.length === 0 ? {} : { actorIds }),
      ...(targetIds.length === 0 ? {} : { targetIds }),
      ...(fromTick === undefined ? {} : { fromTick: integerPositional(fromTick, "from-tick", 0, 2_147_483_647) }),
      ...(toTick === undefined ? {} : { toTick: integerPositional(toTick, "to-tick", 0, 2_147_483_647) }),
    });
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("events", payload, {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "complete-action") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim complete-action 必须提供一个单位 ID");
    return sendMutation(arguments_, { kind: "completeAction", unitId });
  }

  if (subcommand === "select-unit") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim select-unit 必须提供一个单位 ID");
    return sendMutation(arguments_, { kind: "selectUnit", unitId });
  }

  if (subcommand === "center-camera") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId] = requirePositionals(arguments_, 1, "sim center-camera 必须提供一个单位 ID");
    return sendMutation(arguments_, { kind: "centerCameraOnUnit", unitId });
  }

  if (subcommand === "position-action") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId, targetKind, target, x, y] = requirePositionals(
      arguments_,
      5,
      "sim position-action 必须提供单位 ID、action|build、目标和 x/y",
    );
    if (targetKind !== "action" && targetKind !== "build") {
      throw new CliUsageError("sim position-action 目标类型必须是 action 或 build");
    }
    return sendMutation(arguments_, {
      kind: "executePositionAction",
      unitId,
      targetKind,
      target,
      x: finitePositional(x, "x"),
      y: finitePositional(y, "y"),
    });
  }

  if (subcommand === "kill") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const unitIds = requireAtLeastPositionals(arguments_, 1, "sim kill 必须提供至少一个单位 ID");
    return sendMutation(arguments_, { kind: "killUnits", unitIds });
  }

  if (subcommand === "set-unit") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId, property, value] = requirePositionals(
      arguments_,
      3,
      "sim set-unit 必须提供单位 ID、属性名和值",
    );
    return sendMutation(arguments_, {
      kind: "setUnitProperty",
      unitId,
      property,
      value: finitePositional(value, "属性值"),
    });
  }

  if (subcommand === "trigger-action") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms", "mode"]);
    const [unitId, actionName] = requirePositionals(
      arguments_,
      2,
      "sim trigger-action 必须提供单位 ID 和行动名",
    );
    const mode = option(arguments_, "mode");
    return sendMutation(arguments_, { kind: "triggerAction", unitId, actionName, ...(mode === undefined ? {} : { mode }) });
  }

  if (subcommand === "resource") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    if (arguments_.positionals.length !== 2 && arguments_.positionals.length !== 4) {
      throw new CliUsageError("sim resource 必须提供单位 ID、资源名，可选 add|subtract|set 和数值");
    }
    const [unitId, resourceName, operation = "read", value] = arguments_.positionals;
    if (operation !== "read" && operation !== "add" && operation !== "subtract" && operation !== "set") {
      throw new CliUsageError("sim resource 只接受 add、subtract 或 set");
    }
    return sendMutation(arguments_, {
      kind: "resource",
      unitId,
      resourceName,
      operation,
      ...(operation === "read" ? {} : { value: finitePositional(value, "资源数值") }),
    });
  }

  if (subcommand === "memory") {
    assertNoUnknownOptions(arguments_, ["project", "session", "offset", "limit", "timeout-ms"]);
    const [unitId, memoryName, operation = "read", first, second] = arguments_.positionals;
    if (unitId === undefined || memoryName === undefined
      || !["read", "set", "set-element", "append", "clear", "shrink"].includes(operation)) {
      throw new CliUsageError("sim memory 用法：UNIT NAME [read|set VALUE|set-element INDEX VALUE|append VALUE|clear|shrink]");
    }
    const wireOperation = operation === "set-element" ? "setElement" : operation;
    return sendMutation(arguments_, {
      kind: "memory",
      unitId,
      memoryName,
      operation: wireOperation,
      ...(operation === "read" ? {
        offset: integerOption(arguments_, "offset", 0, { min: 0, max: 10_000 }),
        limit: integerOption(arguments_, "limit", 100, { min: 1, max: 1_000 }),
      } : {}),
      ...(operation === "set" || operation === "append" ? { value: memoryValue(first) } : {}),
      ...(operation === "set-element" ? {
        index: integerPositional(first, "Memory 索引", 0, 10_000),
        value: memoryValue(second),
      } : {}),
    });
  }

  if (subcommand === "team-tag") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [teamId, operation, tag] = requirePositionals(
      arguments_,
      3,
      "sim team-tag 必须提供队伍 ID、add|remove|set 和标签名",
    );
    return sendMutation(arguments_, {
      kind: "teamTag",
      teamId: integerPositional(teamId, "队伍 ID", 0, 99),
      operation,
      tag,
    });
  }

  if (subcommand === "unit-tag") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [unitId, operation, tag] = requirePositionals(
      arguments_,
      3,
      "sim unit-tag 必须提供单位 ID、add|remove|set 和标签名",
    );
    return sendMutation(arguments_, { kind: "unitTag", unitId, operation, tag });
  }

  if (subcommand === "freeze-ai") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [state] = requirePositionals(arguments_, 1, "sim freeze-ai 必须提供 on 或 off");
    if (state !== "on" && state !== "off") throw new CliUsageError("sim freeze-ai 只接受 on 或 off");
    return sendMutation(arguments_, { kind: "freezeAi", frozen: state === "on" });
  }

  if (subcommand === "reload-units" || subcommand === "quick-reload") {
    assertNoUnknownOptions(arguments_, ["project", "local-config", "session", "timeout-ms"]);
    requirePositionals(arguments_, 0, `sim ${subcommand} 不接受位置参数`);
    const operation = subcommand === "reload-units" ? "reload_units" : "quick_reload";
    return refreshSimulatorSession(resolve(option(arguments_, "project") ?? process.cwd()), localConfigPath(arguments_),
      await targetSimulatorSession(arguments_), operation, {
        timeoutMs: integerOption(arguments_, "timeout-ms", 30_000, { min: 1_000, max: 60_000 }),
      });
  }

  if (subcommand === "sync") {
    assertNoUnknownOptions(arguments_, ["project", "local-config", "session", "timeout-ms"], ["all"]);
    requirePositionals(arguments_, 0, "sim sync 不接受位置参数");
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const localPath = localConfigPath(arguments_);
    const timeoutMs = integerOption(arguments_, "timeout-ms", 30_000, { min: 1_000, max: 60_000 });
    const selected = option(arguments_, "session");
    const all = arguments_.flags.has("all");
    if (all && selected !== undefined) throw new CliUsageError("--all 与 --session 不能同时使用");

    const loaded = await loadProjectConfig(project);
    const sessions = (await listSimulatorSessions(project, false))
      .filter((session) => session.running && session.projectId === loaded.config.projectId);
    let sessionIds: string[];
    if (selected !== undefined) {
      if (!sessions.some((session) => session.sessionId === selected)) {
        throw new CliUsageError(`找不到活动会话：${selected}`);
      }
      sessionIds = [selected];
    } else if (all) {
      sessionIds = sessions.map((session) => session.sessionId);
    } else if (sessions.length === 1) {
      sessionIds = [sessions[0]?.sessionId ?? ""];
    } else if (sessions.length > 1) {
      throw new CliUsageError("存在多个匹配会话，请提供 --session 或 --all");
    } else {
      sessionIds = [];
    }

    return syncSimulatorSessions(project, localPath, sessionIds, timeoutMs);
  }

  if (subcommand === "scenario-import") {
    assertNoUnknownOptions(arguments_, ["project", "recipe", "recipe-map"]);
    const id = option(arguments_, "recipe");
    const mapping = await readRecipeMapping(arguments_, id);
    if ((id === undefined) === (arguments_.positionals.length === 0) || (arguments_.options.get("recipe")?.length ?? 0) > 1)
      throw new CliUsageError("请选择 --recipe 或 .rwmod/refactor/ 下的场景路径");
    const loaded = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    if (id !== undefined) {
      const { readRecipe } = await import("@rwmod/kb");
      const { mapRecipe } = await import("@rwmod/core");
      const { scenario, source } = mapRecipe(readRecipe(id), mapping);
      if (!scenario) throw new CliUsageError("该配方未提供场景：" + id);
      const suffix = mapping && (Object.keys(mapping.units).length || Object.keys(mapping.paths).length)
        ? "." + createHash("sha256").update(JSON.stringify(scenario)).digest("hex").slice(0, 16) : "";
      const path = ".rwmod/simulator/scenarios/recipes/" + source + "/" + id.replace(/^local:/u, "") + suffix + ".rwsim.json";
      return { scenarios: [await saveImportedScenario(loaded.root, id, path, Buffer.from(JSON.stringify(scenario, null, 2) + "\n"))] };
    }
    const scenarios = [];
    for (const path of arguments_.positionals) scenarios.push(await importLocalSimulatorScenario(loaded.root, path));
    return { scenarios };
  }

  if (subcommand === "recommend") {
    assertNoUnknownOptions(arguments_, ["project", "plan", "limit", "offset"], ["all"]);
    requirePositionals(arguments_, 0, "sim recommend --plan <文件>");
    return recommendSimulatorRuns(resolve(option(arguments_, "project") ?? process.cwd()), requiredOption(arguments_, "plan"),
      arguments_.flags.has("all"), integerOption(arguments_, "limit", 20, { min: 1, max: 500 }),
      integerOption(arguments_, "offset", 0, { min: 0, max: Number.MAX_SAFE_INTEGER }));
  }

  if (subcommand === "run-list") {
    assertNoUnknownOptions(arguments_, ["project", "phase", "limit", "offset", "project-hash"], ["history", "compare-current"]);
    requirePositionals(arguments_, 0, "sim run-list 不接受位置参数");
    const phase = option(arguments_, "phase");
    if (phase !== undefined && !["load", "startup", "run", "stop", "evidence", "record"].includes(phase)) throw new CliUsageError("无效的失败阶段");
    const offset = integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 });
    const limit = integerOption(arguments_, "limit", 10, { min: 1, max: 50 });
    const loaded = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const hash = option(arguments_, "project-hash");
    if (hash !== undefined && !/^[0-9a-f]{64}$/u.test(hash)) throw new CliUsageError("请提供完整项目 SHA-256");
    const { total, runs, ...audit } = await latestScenarioRuns(loaded.root, loaded.config.projectId, hash, arguments_.flags.has("history"),
      false, { phase, offset, limit });
    const current = arguments_.flags.has("compare-current") ? (await scanProjectIdentity(loaded.configPath)).projectHash : undefined;
    const page = await Promise.all(runs.map(async run => ({ ...run, ...await scenarioState(loaded.root, run),
      ...(current ? { matchesCurrentProject: run.projectHash === null ? null : run.projectHash === current } : {}) })));
    return { total, offset, limit, ...audit, runs: page };
  }

  if (subcommand === "tick-metrics") {
    assertNoUnknownOptions(arguments_, ["project", "session", "timeout-ms"]);
    const [action] = requirePositionals(arguments_, 1, "sim tick-metrics 必须提供 start、read 或 stop");
    return openSimulatorSession(await targetSimulatorSession(arguments_)).execute("tick_metrics", SimulatorTickMetricsPayloadSchema.parse({ action }), {
      timeoutMs: integerOption(arguments_, "timeout-ms", 5_000, { min: 100, max: 60_000 }),
    });
  }

  if (subcommand === "opening") {
    assertNoUnknownOptions(arguments_, ["project"]);
    return openingReport(resolve(option(arguments_, "project") ?? process.cwd()), arguments_.positionals);
  }

  if (subcommand === "run-compare") {
    assertNoUnknownOptions(arguments_, ["project", "binding"]);
    const names = requirePositionals(arguments_, 2, "sim run-compare <运行记录A> <运行记录B>");
    if (names.some(name => !/^run-[^/\\:]+\.json$/u.test(name) || name.endsWith(".index.json"))) throw new CliUsageError("请指定两个 run-*.json 文件名");
    const loaded = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    return compareRuns(await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/runs"), names, optionValues(arguments_, "binding"));
  }

  if (subcommand === "batch-read") {
    assertNoUnknownOptions(arguments_, ["project", "limit", "offset", "select"]);
    const [batchId] = requirePositionals(arguments_, 1, "sim batch-read <batchId>");
    const project = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    return simulatorProjection(await readSimulatorBatch(project.root, project.config.projectId, batchId!,
      integerOption(arguments_, "offset", 0, { min: 0, max: Number.MAX_SAFE_INTEGER }),
      integerOption(arguments_, "limit", 20, { min: 1, max: 500 })), optionValues(arguments_, "select"));
  }

  if (subcommand === "run-clean" || subcommand === "run-pin" || subcommand === "run-read") {
    assertNoUnknownOptions(arguments_, subcommand === "run-pin" ? ["project", "pinned"] : subcommand === "run-read"
      ? ["project", "binding", "alias", "team", "field", "view", "unit-id", "epoch", "action-id", "event-type", "event-id", "direction", "depth", "select", "from-tick", "to-tick", "offset", "limit"] : ["project", "batch-max-age-days"],
      subcommand === "run-read" ? ["full", "changes-only", "compact"] : subcommand === "run-clean" ? ["dry-run", "details"] : []);
    const loaded = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const runs = await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/runs");
    if (subcommand === "run-clean") {
      requirePositionals(arguments_, 0, "sim run-clean 不接受位置参数");
      const days = optionValues(arguments_, "batch-max-age-days");
      if (days.length > 1 || (days.length && !/^\d+$/u.test(days[0]!))) throw new CliUsageError("--batch-max-age-days 只接受一个正整数");
      const maxAgeDays = days.length ? integerOption(arguments_, "batch-max-age-days", 0, { min: 1, max: Math.floor(Number.MAX_SAFE_INTEGER / 86_400_000) }) : undefined;
      return cleanupSimulatorRuns(runs, {
        project: loaded.configPath, maxBytes: loaded.config.simulator.logQuotaBytes, dryRun: arguments_.flags.has("dry-run"),
        batches: { root: loaded.root, projectId: loaded.config.projectId, details: arguments_.flags.has("details"), maxAgeDays },
      });
    }
    const [filename] = requirePositionals(arguments_, 1, `sim ${subcommand} <run-*.json>`);
    if (filename === undefined || !/^run-[^/\\:]+\.json$/u.test(filename) || filename.endsWith(".index.json")) throw new CliUsageError("运行记录必须是 runs 下的 run-*.json 文件名");
    const name = filename.slice(0, -".json".length);
    if (subcommand === "run-read") return simulatorProjection(await readRun(runs, name, arguments_), optionValues(arguments_, "select"));
    const pinned = optionalBooleanOption(arguments_, "pinned");
    if (pinned === undefined) throw new CliUsageError("必须提供 --pinned true|false");
    return pinRun(runs, name, pinned);
  }

  if (subcommand === "scenario-check") {
    assertNoUnknownOptions(arguments_, ["project"]);
    if (!arguments_.positionals.length) throw new CliUsageError("请提供场景路径");
    const { root } = await loadProjectConfig(resolve(option(arguments_, "project") ?? process.cwd()));
    const runs = await mapWithConcurrency(arguments_.positionals, 4, async path => {
      try {
        const loaded = await loadSimulatorScenarioFile(root, path);
        return { ok: true, scenario: loaded.projectPath, scenarioHash: loaded.hash, name: loaded.scenario.name, stepCount: loaded.scenario.steps.length, fragmentCount: loaded.scenario.fragments?.length ?? 0, phase: null };
      } catch (error) {
        const { code, message, details } = errorRecord(error);
        return { ok: false, scenario: path, phase: "load", error: { code, message, details } };
      }
    });
    if (runs.some(s => !s.ok)) throw new SimulatorScenarioError("scenario_batch_failed", "场景校验未通过", JSON.parse(JSON.stringify({ runs })));
    return { runs };
  }

  if (subcommand === "run") {
    const batchStart = performance.now();
    assertNoUnknownOptions(
      arguments_,
      ["project", "local-config", "map", "seed", "timeout-ms", "jobs", "ai-difficulty", "no-nukes", "plan", "candidate-plan", "scenario-id", "wait-timeout-ms", "startup-timeout-ms"],
      ["unsafe-dev", "measure-engine-ticks", "compact", "summary", "brief", "prewarm", "progress"],
    );
    if (arguments_.flags.has("brief") && (arguments_.flags.has("summary") || arguments_.flags.has("compact"))) throw new CliUsageError("只选择一种结果精简方式");
    const selectedIds = [...new Set(optionValues(arguments_, "scenario-id"))];
    if (arguments_.positionals.length === 0 && selectedIds.length === 0) throw new CliUsageError("sim run 请提供场景路径或 --scenario-id");
    if (arguments_.positionals.length > 0 && selectedIds.length > 0) throw new CliUsageError("请选择场景路径或 --scenario-id");
    const measureEngineTicks = arguments_.flags.has("measure-engine-ticks");
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const localPath = localConfigPath(arguments_);
    const mapOverride = RelativePathSchema.optional().parse(option(arguments_, "map"));
    const seedOverride = option(arguments_, "seed") === undefined ? undefined
      : integerOption(arguments_, "seed", 1, { min: -2_147_483_648, max: 2_147_483_647 });
    const timeoutMs = integerOption(arguments_, "timeout-ms", 10_000, { min: 1_000, max: 60_000 });
    const jobs = integerOption(arguments_, "jobs", 1, { min: 1, max: 4 });
    const waitTimeoutMs = integerOption(arguments_, "wait-timeout-ms", Math.max(timeoutMs, 30_000), { min: 1_000, max: 3_600_000 });
    const startupTimeoutMs = integerOption(arguments_, "startup-timeout-ms", timeoutMs, { min: 1_000, max: 300_000 });
    const aiDifficulty = SimulatorAiDifficultySchema.optional().parse(option(arguments_, "ai-difficulty"));
    const noNukes = optionalBooleanOption(arguments_, "no-nukes");
    const projectStart = performance.now();
    const candidatePath = option(arguments_, "candidate-plan");
    const fullIndex = candidatePath === undefined ? undefined : await scanProject(project);
    const index = fullIndex ?? await scanProjectIdentity(project);
    const projectMs = Math.round(performance.now() - projectStart);
    const history = selectedIds.length === 0 ? undefined : await latestScenarioRuns(index.root, index.config.projectId);
    const latest = history?.runs ?? [];
    if (history?.issueCount) stderr(`有 ${history.issueCount} 条记录不可读取，按可读的最新记录定位场景。\n`);
    const inputs: { path: string; previousRun: string | null }[] = selectedIds.length === 0 ? arguments_.positionals.map((path) => ({ path, previousRun: null }))
      : selectedIds.map((id) => {
        const previous = latest.find((run) => run.scenarioId === id);
        if (previous === undefined) throw new CliUsageError(`没有找到该场景的运行记录：${id}`);
        return { path: previous.scenario, previousRun: previous.runId };
      });
    const appliedPlanPath = option(arguments_, "plan");
    if (appliedPlanPath !== undefined && candidatePath !== undefined) throw new CliUsageError("请选择 --plan 或 --candidate-plan");
    const candidatePlan = candidatePath === undefined ? undefined : ChangePlanSchema.parse(await readJson(
      await resolveProjectArtifact(index.root, candidatePath, ".rwmod/plans", /\.json$/iu),
    ));
    const appliedPlan = await loadSimulatorRunPlan(index.root, index.config.projectId, index.projectHash, appliedPlanPath);
    const candidate = candidatePlan === undefined ? undefined : await materializeSimulatorCandidate(fullIndex!, candidatePlan);
    let sharedPreparation: ReturnType<typeof prepareSimulatorSession> | undefined;
    try {
      if (candidate !== undefined && !candidate.source.config.simulator.mods.some(({ enabled, id }) => enabled && id === index.config.projectId)) {
        throw new CliUsageError("候选仿真需要启用当前项目的模组 ID");
      }
      const projectHash = candidate?.projectHash ?? index.projectHash;
      const config = candidate?.source.config ?? index.config;
      const plan = candidatePlan === undefined ? appliedPlan : {
        planId: candidatePlan.planId, planHash: candidatePlan.planHash,
        baseProjectHash: candidatePlan.baseProjectHash, afterProjectHash: projectHash,
      };
      const toolkit = await simulatorToolkitProvenance();
      const runsDirectory = await resolveWritableInsideRoot(index.root, ".rwmod/simulator/runs");
      await cleanupSimulatorRuns(runsDirectory, { project: index.configPath, maxBytes: config.simulator.logQuotaBytes });
      let completed = 0;
      // 最多提前加载一个未开局 JVM。每场独立进程，只有拿到名额才能创建地图。
      const warm = arguments_.flags.has("prewarm");
      let slots = jobs;
      const waiters: (() => void)[] = [];
      const results = await mapWithConcurrency(inputs, jobs + Number(warm), async ({ path: input, previousRun }) => {
        let admitted = false;
        const admitWorld = async () => {
          if (slots > 0) slots--;
          else await new Promise<void>(grant => waiters.push(grant));
          admitted = true;
        };
        const previous = previousRun === null ? undefined : latest.find(item => item.runId === previousRun);
        let inputChanges: string[] | null = null;
        let exitCode: number | null | undefined;
        const stop = { sent: false, acknowledged: false, exited: false, exitCode: null as number | null, errors: [] as ReturnType<typeof errorRecord>[] };
        let started = false;
        let phase = "load";
        let startupLogPath: string | null = null;
        let evidencePath: string | null = null;
        let savedRecordPath: string | null = null;
        let id: string | null = null;
        let requestedNoNukes: boolean | null = null;
        let requestedAiDifficulty: string | null = null;
        let engineTickMetrics: SimulatorOperationResult<"tick_metrics"> | undefined;
        let scenarioPath = relative(index.root, resolve(index.root, input)).replaceAll("\\", "/") || ".";
        const startedAt = new Date().toISOString();
        const timingMs: Record<string, number> = {};
        let phaseStart = performance.now();
        const mark = (key: string) => {
          const now = performance.now();
          timingMs[key] = Math.round(now - phaseStart);
          phaseStart = now;
        };
        let summary: {
          readonly map: string | null;
          readonly seed: number | null;
          readonly noNukes: boolean | null;
          readonly aiDifficulty: number | null;
          readonly assertions: readonly JsonValue[];
          readonly observationOnly: boolean | null;
          readonly result: JsonValue;
        } = { map: null, seed: null, noNukes: null, aiDifficulty: null, assertions: [], observationOnly: null, result: null };
        try {
          const loaded = await loadSimulatorScenarioFile(index.root, input);
          scenarioPath = loaded.projectPath;
          id = scenarioId(index.config.projectId, scenarioPath);
          const map = mapOverride ?? loaded.scenario.map ?? config.simulator.defaultMap;
          const seed = seedOverride ?? loaded.scenario.seed ?? config.simulator.seed;
          const roomDifficulty = aiDifficulty ?? loaded.scenario.aiDifficulty ?? config.simulator.aiDifficulty;
          const roomNoNukes = noNukes ?? loaded.scenario.noNukes ?? config.simulator.noNukes;
          if (previous) {
            inputChanges = [];
            if (previous.projectHash !== projectHash) inputChanges.push("projectHash");
            if (previous.scenarioHash !== loaded.hash) inputChanges.push("scenarioHash");
            if (previous.plan?.planHash !== plan?.planHash || previous.plan?.transactionId !== appliedPlan?.transactionId) inputChanges.push("plan");
            if (previous.toolkitBuildHash !== toolkit.buildHash) inputChanges.push("toolkitBuildHash");
          }
          requestedNoNukes = roomNoNukes;
          requestedAiDifficulty = roomDifficulty;
          const runName = `run-${startedAt.replaceAll(":", "-")}-${loaded.hash.slice(0, 12)}-${randomUUID()}`;
          const recordPath = join(runsDirectory, `${runName}.json`);
          const recordingDirectory = join(runsDirectory, `${runName}-recording`);
          let registration: Awaited<ReturnType<typeof readSimulatorSession>> | undefined;
          let dependencies: Awaited<ReturnType<typeof prepareSimulatorSession>>["dependencies"] = [];
          let result: Awaited<ReturnType<typeof runSimulatorScenario>> | undefined;
          let failure: unknown;
          phase = "startup";
          let failurePhase: "startup" | "run" | "stop" | "evidence" = "startup";
          let measuring = false;
          let lastProgress = Date.now();
          mark("load");
          try {
            const preparation = await (sharedPreparation ??= prepareSimulatorSession(index.configPath, localPath, candidate?.source));
            mark("prepareWait");
            if (loaded.scenario.map && mapOverride && loaded.scenario.map !== mapOverride) {
              const expected = await resolveSimulatorMap(loaded.scenario.map, index.config.projectId, preparation.sources);
              const actual = await resolveSimulatorMap(mapOverride, index.config.projectId, preparation.sources);
              if (expected !== actual) throw new SimulatorScenarioError("simulator_preconditions_mismatch",
                "场景指定的地图与本次覆盖值不一致", { expected, actual });
            }
            dependencies = preparation.dependencies;
            const startup = await startSimulatorSession(index.configPath, {
              preparation,
              ...(warm && { admitWorld }),
              onExit: code => { exitCode = code; },
              map,
              seed,
              timeoutMs: startupTimeoutMs,
              startPaused: true,
              unsafeDev: arguments_.flags.has("unsafe-dev"),
              aiDifficulty: roomDifficulty,
              noNukes: roomNoNukes,
              projectHash,
              recordingDirectory,
            });
            const { preflight, spawn, ready, stages, permitWait } = startup.timingMs;
            Object.assign(timingMs, { preflight, spawn, ready }, permitWait === undefined ? {} : { permitWait });
            for (const [key, ms] of Object.entries(stages ?? {})) timingMs["engine." + key] = ms;
            started = true;
            startupLogPath = startup.logPath;
            registration = await readSimulatorSession(index.configPath, startup.sessionId);
            if (measureEngineTicks) {
              await openSimulatorSession(registration).execute("tick_metrics", { action: "start" }, { timeoutMs });
              measuring = true;
            }
            phase = "run";
            mark("startup");
            result = await runSimulatorScenario(registration, loaded.scenario, {
              timeoutMs, inputs: preparation,
              progress(tick) {
                if (!arguments_.flags.has("progress") || Date.now() - lastProgress < 3000) return;
                lastProgress = Date.now();
                stderr(`[运行中] ${scenarioPath} Tick ${tick} 已用 ${Math.round((lastProgress - Date.parse(startedAt)) / 1000)} 秒\n`);
              },
              waitTimeoutMs,
            });
          } catch (error) {
            failure = error;
            failurePhase = phase === "run" ? "run" : "startup";
            if (error instanceof SimulatorStartupError) startupLogPath = error.logPath;
          }
          mark(phase);
          if (previous && inputChanges) {
            if (!previous.room || !registration) inputChanges.push("roomUnknown");
            else {
              if (previous.room.map !== registration.map) inputChanges.push("map");
              if (previous.room.seed !== registration.seed) inputChanges.push("seed");
              if (previous.room.noNukes !== (registration.noNukes ?? null)) inputChanges.push("noNukes");
              if (previous.room.aiDifficulty !== (registration.aiDifficulty ?? null)) inputChanges.push("aiDifficulty");
              if (previous.engineBuildHash !== registration.engineBuildHash) inputChanges.push("engineBuildHash");
            }
          }
          if (registration !== undefined) {
            const cleanupError = (error: unknown) => {
              stop.errors.push(errorRecord(error));
              if (failure === undefined) { failure = error; failurePhase = "stop"; }
            };
            if (measuring) {
              try { engineTickMetrics = await openSimulatorSession(registration).execute("tick_metrics", { action: "stop" }, { timeoutMs }); }
              catch (error) { cleanupError(error); }
            }
            try {
              await openSimulatorSession(registration).execute("control", { action: "stop" }, {
                timeoutMs, onSent: () => { stop.sent = true; },
              });
              stop.acknowledged = true;
            } catch (error) { cleanupError(error); }
            // 应答前断连不代表正常退出，独立核对本次子进程和登记会话。
            try { await waitForSimulatorStop(index.configPath, registration.sessionId, timeoutMs, () => exitCode); }
            catch (error) { cleanupError(error); }
            stop.exited = exitCode !== undefined;
            stop.exitCode = exitCode ?? null;
            mark("stop");
          }
          if (result === undefined && failure === undefined) {
            failure = new SimulatorScenarioError("scenario_result_missing", "场景执行未返回结果");
          }
          const finishedAt = new Date().toISOString();
          const evidence = simulatorScenarioFailureEvidence(failure);
          const fullEvidence = result ?? evidence;
          const summarized = result === undefined ? null : summarizeSimulatorScenarioEvidence(result);
          const partial = evidence === null ? null : summarizeSimulatorScenarioEvidence(evidence);
          const assertions = summarized?.["assertions"] ?? partial?.["assertions"];
          summary = {
            map: registration?.map ?? map, seed: registration?.seed ?? seed,
            noNukes: registration?.noNukes ?? null, aiDifficulty: registration?.aiDifficulty ?? null,
            assertions: Array.isArray(assertions) ? assertions : [],
            observationOnly: result === undefined ? null : (result.assertions?.length ?? 0) === 0,
            result: summarized ?? partial,
          };
          phase = "evidence";
          let evidenceError;
          if (fullEvidence !== null) {
            const path = join(recordingDirectory, "scenario-evidence.json.gz");
            try {
              if (typeof fullEvidence !== "object" || Array.isArray(fullEvidence)) throw new Error("场景证据格式无效");
              const eventSegments: Record<string, string> = {};
              for (const name of await readdir(recordingDirectory)) {
                if (!/^events-\d+\.jsonl\.gz$/u.test(name)) continue;
                const file = await resolveWritableInsideRoot(recordingDirectory, name);
                const hash = createHash("sha256");
                for await (const chunk of createReadStream(file)) hash.update(chunk);
                eventSegments[name] = hash.digest("hex");
              }
              await writeSimulatorScenarioEvidence(path, { ...fullEvidence, eventSegments });
              evidencePath = path;
            } catch (error) {
              evidenceError = errorRecord(error);
              if (failure === undefined) { failure = error; failurePhase = "evidence"; }
            }
          }
          phase = "record";
          mark("evidence");
          const record = SimulatorScenarioRunRecordSchema.parse({
            timingMs: { ...timingMs, throughEvidence: Date.now() - Date.parse(startedAt) },
            schemaVersion: SIMULATOR_RUN_RECORD_VERSION,
            status: failure === undefined ? "success" : "failed",
            phase: failure === undefined ? null : failurePhase,
            stop: started ? stop : null,
            ...(previousRun === null ? {} : { previousRun }),
            ...(engineTickMetrics === undefined ? {} : { engineTickMetrics }),
            pinned: false,
            startedAt,
            finishedAt,
            project: { id: index.config.projectId, hash: projectHash },
            toolkit,
            dependencies,
            plan,
            scenario: { path: loaded.projectPath, name: loaded.scenario.name, hash: loaded.hash, content: loaded.scenario },
            map: registration?.map ?? map,
            requestedMap: map,
            seed: registration?.seed ?? seed,
            requestedNoNukes: roomNoNukes,
            requestedAiDifficulty: roomDifficulty,
            ...(registration?.noNukes === undefined ? {} : { noNukes: registration.noNukes }),
            ...(registration?.aiDifficulty === undefined ? {} : { aiDifficulty: registration.aiDifficulty }),
            engine: registration === undefined
              ? null
              : {
                  protocolVersion: registration.protocolVersion,
                  schemaHash: registration.schemaHash,
                  engineBuildHash: registration.engineBuildHash,
                  gameVersion: registration.gameVersion,
                  ...(registration.engineVersion === undefined ? {} : { version: registration.engineVersion }),
                  ...(registration.engineSource === undefined ? {} : { source: registration.engineSource }),
            },
            startupLogPath,
            recordingDirectory,
            evidencePath,
            result: summarized,
            evidence: partial, ...(evidenceError ? { evidenceError } : {}),
            error: failure === undefined ? null : errorRecord(failure),
          });
          await publishRun(runsDirectory, runName, record);
          mark("record");
          timingMs["total"] = Date.now() - Date.parse(startedAt);
          savedRecordPath = recordPath;
          return { ok: failure === undefined, phase: failure === undefined ? null : failurePhase, timingMs,
            initialStateHash: registration?.initialStateHash ?? null, dependencyHash: registration?.dependencyHash ?? null,
            evidence: batchEvidence(fullEvidence),
            stop: record.stop, inputChanges, scenarioHash: loaded.hash, engineBuildHash: record.engine?.engineBuildHash ?? null,
            requestedMap: map, recordPath, runId: basename(recordPath), scenario: scenarioPath, scenarioId: id, previousRun, requestedNoNukes, requestedAiDifficulty, engineTickMetrics: engineTickMetrics ?? null, startupLogPath, evidencePath, ...summary,
            expectedRejectionCount: Number(summarized?.["expectedRejectionCount"] ?? partial?.["expectedRejectionCount"] ?? 0),
            assertionCount: summary.assertions.length, error: record.error, ...(evidenceError ? { evidenceError } : {}) };
        } catch (error) {
          mark(phase);
          const reportedError = errorRecord(error);
          let recordError: ReturnType<typeof errorRecord> | undefined;
          if (phase === "load") {
            id = scenarioId(index.config.projectId, scenarioPath);
            const record = SimulatorScenarioLoadFailureRecordSchema.parse({
              schemaVersion: SIMULATOR_RUN_RECORD_VERSION, status: "failed", phase, pinned: false,
              startedAt, finishedAt: new Date().toISOString(), project: { id: index.config.projectId, hash: projectHash },
              toolkit, plan, scenario: { path: scenarioPath }, ...(previousRun === null ? {} : { previousRun }), error: reportedError,
            });
            const name = `run-${startedAt.replaceAll(":", "-")}-${id.slice(0, 12)}-${randomUUID()}`;
            const recordPath = join(runsDirectory, `${name}.json`);
            try {
              await publishRun(runsDirectory, name, record);
              savedRecordPath = recordPath;
            } catch (failure) { recordError = errorRecord(failure); }
          }
          timingMs["total"] = Date.now() - Date.parse(startedAt);
          return {
            evidence: batchEvidence(null), initialStateHash: null, dependencyHash: null, engineBuildHash: null,
            ok: false, phase, timingMs, stop: started ? stop : null, inputChanges, recordPath: savedRecordPath, runId: savedRecordPath === null ? null : basename(savedRecordPath),
            scenario: scenarioPath, scenarioId: id, previousRun, requestedNoNukes, requestedAiDifficulty,
            engineTickMetrics: engineTickMetrics ?? null, startupLogPath, evidencePath, ...summary,
            expectedRejectionCount: 0, assertionCount: summary.assertions.length, error: reportedError, ...(recordError === undefined ? {} : { recordError }) };
        } finally {
          if (admitted) {
            const grant = waiters.shift();
            if (grant) grant();
            else slots++;
          }
          if (arguments_.flags.has("progress")) stderr(`[${++completed}/${inputs.length}] ${scenarioPath}\n`);
        }
      });
      await cleanupSimulatorRuns(runsDirectory, { project: index.configPath, maxBytes: config.simulator.logQuotaBytes,
        protectedRuns: new Set(results.flatMap(r => r.runId ? [r.runId] : [])) });
      const runs = results.map(run => ({
        ...run,
        assertionsPassed: run.assertionCount === 0 ? null : run.assertions.every(a => a !== null && typeof a === "object" && !Array.isArray(a) && a["passed"] === true),
        evidenceWritten: run.evidencePath !== null,
      }));
      const counts = { passed: 0, failed: 0, observations: 0, assertedPassed: 0, expectedRejections: 0 };
      const groups = new Map<string, { phase: string | null; code: string; cause: string; scenarios: string[] }>();
      const compact = arguments_.flags.has("compact");
      for (const run of runs) {
        counts.expectedRejections += run.expectedRejectionCount;
        if (run.ok && run.assertionsPassed) counts.assertedPassed++;
        if (run.ok) counts.passed++;
        else counts.failed++;
        if (run.observationOnly === true) counts.observations++;
        if (run.error) {
          const message = run.error.message;
          const cause = (message.match(/首次加载错误：([^\r\n]+)/u)?.[1] ?? message.split(/\r?\n/u)[0]!)
            .replace(/，日志：.*$/u, "").replaceAll(index.root, "<project>").replaceAll(index.root.replaceAll("\\", "/"), "<project>")
            .replace(/\brun-\d{4}-\d\d-\d\dT[\w.-]+-recording\b/gu, "<recording>").replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu, "<id>");
          const { code } = briefError(run.error);
          const key = JSON.stringify([run.phase, code, cause, run.map]);
          const entry = groups.get(key) ?? { phase: run.phase, code, cause, scenarios: [] };
          entry.scenarios.push(run.scenario);
          groups.set(key, entry);
        }
      }
      const snapshot = await sharedPreparation?.catch(() => undefined);
      const timingMs = {
        project: projectMs, inputs: snapshot?.inputMs ?? null,
        batchWall: Math.round(performance.now() - batchStart),
        cumulative: runs.reduce((sum, r) => sum + (r.timingMs["total"] ?? 0), 0),
      };
      const first = runs.find(run => !run.ok);
      const brief = arguments_.flags.has("brief");
      const summary = brief || arguments_.flags.has("summary") ? {
        counts: { ...counts, assertions: runs.reduce((sum, run) => sum + run.assertionCount, 0) },
        jobs, timingMs, projectHash,
        firstFailure: first ? { scenario: first.scenario, phase: first.phase,
          ...(first.error && { ...briefError(first.error), message: first.error.message.split(/\r?\n/u)[0]?.slice(0, 512) }) } : null,
        runs: runs.map(run => ({
          scenario: run.scenario, runId: run.runId, ok: run.ok, phase: run.phase, assertionCount: run.assertionCount,
          expectedRejectionCount: run.expectedRejectionCount, observationOnly: run.observationOnly,
          evidenceWritten: run.evidenceWritten, ...(run.error && { error: briefError(run.error) }),
        })),
      } : null;
      const report = brief && summary ? {
        batchId: await saveSimulatorBatch(index.root, index.config.projectId, summary, writeJsonFile),
        counts: summary.counts, batchWall: timingMs.batchWall,
        ...(first ? { firstFailure: summary.firstFailure, failed: summary.runs.filter(r => !r.ok).map(r => r.runId) } : {}),
      } : summary ?? {
        timingMs,
        inputs: snapshot ? { verification: "host-isolated", dependencyHash: snapshot.dependencyHash, sources: snapshot.dependencies.map(({ sourcePath: _, ...item }) => item) } : null,
        projectId: index.config.projectId, projectHash, plan, toolkit, jobs, counts, failureGroups: [...groups.values()],
        evidenceSummary: runs.map(run => ({
          runId: run.runId, scenario: run.scenario, recordPath: run.recordPath, evidencePath: run.evidencePath,
          map: run.map, seed: run.seed, dependencyHash: run.dependencyHash, engineBuildHash: run.engineBuildHash,
          initialStateHash: run.initialStateHash, assertionCount: run.assertionCount, assertionsPassed: run.assertionsPassed,
          ok: run.ok, phase: run.phase, ...run.evidence,
        })),
        runs: compact ? runs.map(({ assertions, result, error, recordPath, engineTickMetrics, evidence, ...run }) => ({
          ...run, error: error ? briefError(error) : null,
        })) : runs.map(({ evidence, ...run }) => run)
      };
      const failed = runs.filter((run) => !run.ok);
      if (failed.length > 0) {
        throw new SimulatorScenarioError("scenario_batch_failed", brief ? `${failed.length} 个场景失败，请按 batchId 回查` : `${failed.length} 个场景失败：${failed.map((run) => run.scenario).join("、")}`,
          JSON.parse(JSON.stringify(report)) as JsonValue);
      }
      return report;
    } finally {
      await (await sharedPreparation?.catch(() => undefined))?.dispose();
    }
  }

  if (subcommand === "verify") {
    assertNoUnknownOptions(
      arguments_,
      ["project", "local-config", "baseline-session", "candidate-session", "timeout-ms"],
    );
    const [scenarioPath] = requirePositionals(
      arguments_,
      1,
      "sim verify 必须提供一个 .rwsim.json 场景",
    );
    const baselineSessionId = requiredOption(arguments_, "baseline-session");
    const candidateSessionId = requiredOption(arguments_, "candidate-session");
    if (baselineSessionId === candidateSessionId) {
      throw new CliUsageError("基线会话与候选会话必须不同");
    }
    const project = resolve(option(arguments_, "project") ?? process.cwd());
    const index = await scanProjectIdentity(project);
    const loaded = await loadSimulatorScenarioFile(index.root, scenarioPath ?? "");
    const timeoutMs = integerOption(arguments_, "timeout-ms", 10_000, { min: 1_000, max: 60_000 });
    const baselineRegistration = await readSimulatorSession(index.configPath, baselineSessionId);
    const candidateRegistration = await readSimulatorSession(index.configPath, candidateSessionId);
    const registrations = [baselineRegistration, candidateRegistration] as const;
    const assertProofAvailable = async (): Promise<void> => {
      for (const registration of registrations) {
        const proof = parseSimulatorConsistencyProofStatus(
          await openSimulatorSession(registration).execute("status", {}, { timeoutMs }),
        );
        if (!proof.consistencyProofAvailable) {
          throw new SimulatorScenarioError(
            "consistency_proof_unavailable",
            `会话 ${registration.sessionId} 已 tainted，不能用于一致性证明`,
          );
        }
      }
    };
    await assertProofAvailable();

    const local = await loadSimulatorLocalConfig(localConfigPath(arguments_));
    const snapshot = await resolveSimulatorSources(index, local);
    const { dependencyHash } = snapshot;
    const expectedMap = await resolveSimulatorMap(loaded.scenario.map ?? index.config.simulator.defaultMap, index.config.projectId, snapshot.sources)
      .finally(() => snapshot.dispose());
    const expectedSeed = loaded.scenario.seed ?? index.config.simulator.seed;
    const expectedDifficulty = SimulatorAiDifficultySchema.options.indexOf(loaded.scenario.aiDifficulty ?? index.config.simulator.aiDifficulty) - 2;
    const expected = { projectId: index.config.projectId, map: expectedMap, seed: expectedSeed,
      noNukes: loaded.scenario.noNukes ?? index.config.simulator.noNukes, aiDifficulty: expectedDifficulty,
      projectHash: index.projectHash, dependencyHash };
    const differences: JsonValue[] = [];
    const requestedRoom = { noNukes: expected.noNukes, aiDifficulty: loaded.scenario.aiDifficulty ?? index.config.simulator.aiDifficulty,
      map: loaded.scenario.map ?? index.config.simulator.defaultMap, seed: expectedSeed };
    for (const registration of registrations) {
      const status = await openSimulatorSession(registration).execute("control", { action: "pause" }, { timeoutMs });
      for (const [key, value] of Object.entries(expected)) {
        const actual = registration[key as keyof typeof expected];
        if (actual !== value) differences.push({ sessionId: registration.sessionId, field: key, expected: value, actual: actual ?? null });
      }
      for (const field of ["map", "seed", "noNukes", "aiDifficulty"] as const) {
        if (status[field] !== registration[field]) differences.push({ sessionId: registration.sessionId, field, expected: registration[field] ?? null, actual: status[field] ?? null, source: "status" });
      }
      if (registration.initialStateHash === undefined || status.stateHash !== registration.initialStateHash) {
        differences.push({ sessionId: registration.sessionId, field: "initialStateHash", expected: registration.initialStateHash ?? null, actual: status.stateHash });
      }
    }
    if (baselineRegistration.initialStateHash !== candidateRegistration.initialStateHash) {
      differences.push({ field: "initialStateHash", baseline: baselineRegistration.initialStateHash ?? null, candidate: candidateRegistration.initialStateHash ?? null });
    }
    if (differences.length > 0) throw new SimulatorScenarioError("simulator_preconditions_mismatch", "仿真比较前提不一致", { requestedRoom, differences });
    if (baselineRegistration.gameVersion !== candidateRegistration.gameVersion) {
      throw new CliUsageError("基线会话与候选会话的游戏版本不一致");
    }
    if (baselineRegistration.engineBuildHash === candidateRegistration.engineBuildHash) {
      throw new CliUsageError("两个会话的引擎构建哈希相同，拒绝将同构双跑标记为基线验证");
    }

    const [baselineInputs, candidateInputs] = await Promise.all([
      readSimulatorInputs(index.root, baselineSessionId), readSimulatorInputs(index.root, candidateSessionId),
    ]);
    if (baselineInputs.refreshed || candidateInputs.refreshed) {
      throw new SimulatorScenarioError("consistency_proof_unavailable", "热更新会话需重新冷启动才能用于引擎比较");
    }
    const baseline = await runSimulatorScenario(baselineRegistration, loaded.scenario, {
      inputs: baselineInputs,
      timeoutMs,
      waitTimeoutMs: Math.max(timeoutMs, 30_000),
    });
    const candidate = await runSimulatorScenario(candidateRegistration, loaded.scenario, {
      inputs: candidateInputs,
      timeoutMs,
      waitTimeoutMs: Math.max(timeoutMs, 30_000),
    });
    await assertProofAvailable();
    const comparison = compareSimulatorScenarioResults(baseline, candidate);
    const report = {
      mode: "external_sessions",
      scenario: { path: loaded.projectPath, name: loaded.scenario.name, hash: loaded.hash },
      map: expectedMap,
      seed: expectedSeed,
      baseline: {
        sessionId: baseline.sessionId,
        engineBuildHash: baseline.engineBuildHash,
        endTick: baseline.endTick,
        stateHash: baseline.stateHash,
      },
      candidate: {
        sessionId: candidate.sessionId,
        engineBuildHash: candidate.engineBuildHash,
        endTick: candidate.endTick,
        stateHash: candidate.stateHash,
      },
      comparison,
    };
    if (!comparison.consistent) {
      throw new SimulatorScenarioError(
        "simulator_state_mismatch",
        `场景在检查点 ${comparison.firstDifference?.checkpointIndex ?? 0} 出现状态差异`,
        JSON.parse(JSON.stringify(report)) as JsonValue,
      );
    }
    return report;
  }

  throw new CliUsageError("sim 子命令必须是 id-domains、init、link、source-link、status、start、gui、list、stop、control、until、inspect、audio、state、query、spawn、unit、units、screenshot、capture、capture-list、capture-compare、click、scroll、unit-actions、unit-runtime、projectiles、effects、events、trace、queue-action、complete-action、select-unit、center-camera、position-action、kill、set-unit、trigger-action、resource、memory、team-tag、unit-tag、freeze-ai、reload-units、quick-reload、sync、run、batch-read、recommend、run-list、run-clean、run-pin、run-read、opening、run-compare、scenario-check、scenario-import、profile、break、balance、replay、tick-metrics 或 verify");
}
