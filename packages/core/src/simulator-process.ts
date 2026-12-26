import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { SimulatorSessionIdSchema, type SimulatorSessionRegistration, type SimulatorAiDifficulty } from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { readSimulatorInputs } from "./simulator-inputs.js";
import { syncHooksForSimulator } from "./hooks.js";
import { SimulatorRemoteError } from "./simulator-client.js";
import { acquireLockFile } from "./project-lock.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { openSimulatorSession, type SimulatorExecuteOptions } from "./simulator-operation.js";
import { scanProjectHash } from "./scan.js";
import {
  defaultSimulatorLocalConfigPath,
  loadSimulatorLocalConfig,
  resolveSimulatorSources,
  resolveSimulatorMap,
  simulatorInstallation,
} from "./simulator-local.js";
import {
  readSimulatorSessionSummary,
  readSimulatorSession,
  simulatorSessionDirectory,
} from "./simulator-session.js";

export interface StartSimulatorOptions {
  readonly localConfigPath?: string;
  readonly map?: string;
  readonly seed?: number;
  readonly timeoutMs?: number;
  readonly startPaused?: boolean;
  readonly unsafeDev?: boolean;
  readonly eventLimitBytes?: number;
  readonly recordingDirectory?: string;
  readonly aiDifficulty?: SimulatorAiDifficulty;
  readonly noNukes?: boolean;
  readonly projectHash?: string;
  readonly preparation?: Awaited<ReturnType<typeof prepareSimulatorSession>>;
  readonly admitWorld?: () => Promise<void>;
  readonly onExit?: (code: number | null) => void;
}

function inputSummary(inputs: Awaited<ReturnType<typeof resolveSimulatorSources>>) {
  return { verification: "host-isolated", dependencyHash: inputs.dependencyHash,
    sources: inputs.dependencies.map(({ sourcePath: _, ...rest }) => rest) };
}

interface StartupTimings {
  readonly stages?: Record<string, number>;
  readonly permitWait?: number;
  readonly inputs: number;
  readonly preflight: number;
  readonly spawn: number;
  readonly ready: number;
}

export interface StartedSimulatorSession {
  readonly opening?: SimulatorSessionRegistration["opening"];
  readonly initialStateHash?: string | undefined;
  readonly timingMs: StartupTimings;
  readonly component: Awaited<ReturnType<typeof simulatorInstallation>>;
  readonly inputs?: ReturnType<typeof inputSummary>;
  readonly sessionId: string;
  readonly pid: number;
  readonly registrationPath: string;
  readonly logPath: string;
  readonly map?: string;
  readonly seed?: number;
  readonly noNukes?: boolean;
  readonly aiDifficulty?: number;
  readonly recordingDirectory?: string;
}

export interface StartSimulatorGuiOptions {
  readonly startPaused?: boolean;
  readonly localConfigPath?: string;
  readonly map?: string;
  readonly modIds?: readonly string[];
  readonly seed?: number;
  readonly width?: number;
  readonly height?: number;
  readonly timeoutMs?: number;
  readonly aiDifficulty?: SimulatorAiDifficulty;
  readonly noNukes?: boolean;
  readonly projectHash?: string;
}

export interface StartedSimulatorGui {
  readonly status?: import("@rwmod/schema").SimulatorStatus;
  readonly opening?: SimulatorSessionRegistration["opening"];
  readonly initialStateHash?: string | undefined;
  readonly timingMs: StartupTimings;
  readonly component: Awaited<ReturnType<typeof simulatorInstallation>>;
  readonly inputs?: ReturnType<typeof inputSummary>;
  readonly sessionId: string;
  readonly pid: number;
  readonly registrationPath: string;
  readonly logPath: string;
  readonly map?: string;
  readonly seed?: number;
  readonly noNukes?: boolean;
  readonly aiDifficulty?: number;
  readonly projectId: string;
  readonly mods: readonly string[];
}

function checkSnapshotHash(actual: string | undefined, expected: string) {
  if (actual !== undefined && actual !== expected) throw Object.assign(
    new Error("隔离输入与预检项目指纹不一致，请检查已变化的源码、被排除的配置或素材后重试"),
    { code: "simulator_input_mismatch" });
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function requireGuiNatives(home: string): Promise<void> {
  if (process.platform !== "win32") return;
  const directory = join(home, "app", "natives");
  const missing: string[] = [];
  for (const name of ["rocketConnector64.dll", "RocketCore.dll"]) {
    try {
      if (!(await stat(join(directory, name))).isFile()) missing.push(name);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code !== "ENOENT") throw error;
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(`仿真器镜像缺少 GUI 原生依赖：${missing.join(", ")}`);
  }
}

export function createSimulatorGuiEnvironment(
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  if (process.platform !== "win32") return result;
  const pathKey = Object.keys(result).find((key) => key.toLowerCase() === "path") ?? "Path";
  const nativeDirectory = join(home, "app", "natives");
  const inheritedPath = result[pathKey];
  result[pathKey] = inheritedPath === undefined || inheritedPath.length === 0
    ? nativeDirectory
    : `${nativeDirectory}${delimiter}${inheritedPath}`;
  return result;
}

const GUI_READY_MARKER = "RWMOD_SIMULATOR_GUI_READY";
const GUI_CRASH_MARKER = "uncaughtException start";

async function readGuiLog(logPath: string): Promise<string> {
  try {
    return await readFile(logPath, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return "";
    throw error;
  }
}

export class SimulatorStartupError extends Error {
  readonly code = "simulator_startup_failed";

  constructor(message: string, readonly logPath: string, logText: string) {
    const lines = logText.trim().split(/\r?\n/u);
    const firstError = lines.find((line) => /mod_load_failed|map_load_failed|startup_failed|Error loading|Exception:/u.test(line));
    const tail = logText.trim().slice(-4_000);
    super(`${message}，日志：${logPath}${firstError === undefined ? "" : `\n首次加载错误：${firstError}`}${tail.length === 0 ? "" : `\n日志尾部：\n${tail}`}`);
  }
}

async function terminateGuiProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolveTermination) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {
        child.kill();
        resolveTermination();
      });
      killer.once("exit", () => resolveTermination());
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}

async function waitForGuiReady(
  child: ChildProcess,
  logPath: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logText = await readGuiLog(logPath);
    if (logText.includes(GUI_READY_MARKER)) return;
    if (logText.includes(GUI_CRASH_MARKER)) {
      await terminateGuiProcess(child);
      throw new SimulatorStartupError("有头仿真器在就绪前崩溃", logPath, logText);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new SimulatorStartupError("有头仿真器在就绪前退出", logPath, logText);
    }
    await delay(100);
  }
  const logText = await readGuiLog(logPath);
  await terminateGuiProcess(child);
  throw new SimulatorStartupError(`等待有头仿真器就绪超时（${timeoutMs}ms）`, logPath, logText);
}

export async function startSimulatorGui(
  project: string,
  options: StartSimulatorGuiOptions = {},
): Promise<StartedSimulatorGui> {
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  if (!Number.isInteger(width) || width < 640 || width > 7680) {
    throw new Error("width 必须是 640 到 7680 之间的整数");
  }
  if (!Number.isInteger(height) || height < 480 || height > 4320) {
    throw new Error("height 必须是 480 到 4320 之间的整数");
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 120_000) {
    throw new Error("timeoutMs 必须是 500 到 120000 之间的整数");
  }
  const loaded = await loadProjectConfig(project);
  const localPath = options.localConfigPath ?? defaultSimulatorLocalConfigPath();
  const local = await loadSimulatorLocalConfig(localPath);
  const component = await simulatorInstallation(localPath, local);
  const inputStart = performance.now();
  const inputs = await resolveSimulatorSources(loaded, local, options.modIds);
  try {
    return await launchGui(loaded, component, inputs, options, width, height, timeoutMs, inputStart);
  } catch (error) {
    await inputs.dispose();
    throw error;
  }
}

async function launchGui(loaded: Awaited<ReturnType<typeof loadProjectConfig>>, component: StartedSimulatorGui["component"],
  inputs: Awaited<ReturnType<typeof resolveSimulatorSources>>, options: StartSimulatorGuiOptions,
  width: number, height: number, timeoutMs: number, inputStart: number) {
  const preflight = performance.now();
  const { sources, dependencyHash, id: sessionId } = inputs;
  const project = loaded.configPath;
  const requestedMap = options.map ?? loaded.config.simulator.defaultMap;
  const map = await resolveSimulatorMap(requestedMap, loaded.config.projectId, sources);
  const seed = options.seed ?? loaded.config.simulator.seed;
  const aiDifficulty = options.aiDifficulty ?? loaded.config.simulator.aiDifficulty;
  const noNukes = options.noNukes ?? loaded.config.simulator.noNukes;
  const projectHash = options.projectHash ?? await scanProjectHash(loaded.configPath);
  checkSnapshotHash(inputs.snapshotProjectHash, projectHash);
  const { selectedHome: home, launcher } = component;
  await requireGuiNatives(home);
  const sessionDirectory = await simulatorSessionDirectory(project);
  const runDirectory = join(dirname(sessionDirectory), "runs");
  await mkdir(runDirectory, { recursive: true });
  const logPath = join(
    runDirectory,
    `gui-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.log`,
  );
  const log = await open(logPath, "a");
  const arguments_ = [
    "--gui",
    "--project-id",
    loaded.config.projectId,
    "--seed",
    String(seed),
    "--map",
    map,
    "--session-directory",
    sessionDirectory,
    "--session-id",
    sessionId,
    "--width",
    String(width),
    "--height",
    String(height),
  ];
  arguments_.push("--ai-difficulty", aiDifficulty, "--no-nukes", String(noNukes),
    "--requested-map", requestedMap, "--project-hash", projectHash, "--dependency-hash", dependencyHash);
  for (const [id, path] of Object.entries(sources)) arguments_.push("--mod-source", `${id}=${path}`);
  if (options.startPaused) arguments_.push("--start-paused");
  const spawning = performance.now();
  const child = spawn(launcher, arguments_, {
    cwd: home,
    detached: true,
    env: createSimulatorGuiEnvironment(home),
    windowsHide: false,
    stdio: ["ignore", log.fd, log.fd],
  });
  try {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once("spawn", resolveSpawn);
      child.once("error", rejectSpawn);
    });
  } catch (error) {
    throw new SimulatorStartupError(`无法启动仿真器：${error instanceof Error ? error.message : String(error)}`, logPath, await readGuiLog(logPath));
  } finally {
    await log.close();
  }
  if (child.pid === undefined) throw new Error("有头仿真器进程未返回 PID");
  const waiting = performance.now();
  let registration, status;
  try {
    await inputs.retain(child.pid, false);
    await waitForGuiReady(child, logPath, timeoutMs);
    registration = await readSimulatorSession(project, sessionId);
    if (options.startPaused) {
      status = await openSimulatorSession(registration).execute("status", {}, { timeoutMs });
      if (!status.paused || status.stepRemaining === undefined) throw new Error("当前 GUI 引擎不支持暂停启动和可靠步进，请更新模拟器");
    }
    if (registration.pid !== child.pid) await inputs.retain(registration.pid, false);
  } catch (error) {
    await terminateGuiProcess(child);
    throw error;
  }
  child.unref();
  return {
    timingMs: {
      inputs: Math.round(preflight - inputStart), preflight: Math.round(spawning - preflight),
      spawn: Math.round(waiting - spawning), ready: Math.round(performance.now() - waiting),
    },
    sessionId,
    component,
    ...(status ? { status } : {}),
    opening: registration.opening, initialStateHash: registration.initialStateHash,
    pid: registration.pid,
    registrationPath: join(sessionDirectory, `${sessionId}.json`),
    logPath,
    map: registration.map,
    seed: registration.seed,
    ...(registration.noNukes === undefined ? {} : { noNukes: registration.noNukes }),
    ...(registration.aiDifficulty === undefined ? {} : { aiDifficulty: registration.aiDifficulty }),
    projectId: loaded.config.projectId,
    mods: Object.keys(sources),
    inputs: inputSummary(inputs),
  };
}

export async function prepareSimulatorSession(
  project: string,
  localConfigPath = defaultSimulatorLocalConfigPath(),
  source?: Awaited<ReturnType<typeof loadProjectConfig>> & { overlay?: ReadonlyMap<string, Uint8Array | null> },
) {
  const loaded = source ?? await loadProjectConfig(project);
  const local = await loadSimulatorLocalConfig(localConfigPath);
  const component = await simulatorInstallation(localConfigPath, local);
  const { selectedHome: simulatorHome, launcher } = component;
  const inputStart = performance.now();
  const resolved = await resolveSimulatorSources(loaded, local);
  return { loaded, simulatorHome, launcher, component, inputMs: Math.round(performance.now() - inputStart), ...resolved };
}

export async function startSimulatorSession(
  project: string,
  options: StartSimulatorOptions = {},
): Promise<StartedSimulatorSession> {
  if (options.recordingDirectory !== undefined && !isAbsolute(options.recordingDirectory)) {
    throw new Error("recordingDirectory 必须是绝对路径");
  }
  if (options.eventLimitBytes !== undefined
    && (!Number.isSafeInteger(options.eventLimitBytes)
      || options.eventLimitBytes < 1_024
      || options.eventLimitBytes > 1_073_741_824)) {
    throw new Error("eventLimitBytes 必须是 1024 到 1073741824 之间的整数");
  }
  const preparation = options.preparation ?? await prepareSimulatorSession(project, options.localConfigPath);
  try {
    return await launchServer(preparation, options);
  } catch (error) {
    if (!options.preparation) await preparation.dispose();
    throw error;
  }
}

async function readStartupStages(logPath: string) {
  // 旧版引擎不输出分段；缺失时不填零。只读尾部，避免把游戏日志带入回执。
  const file = await open(logPath, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 32768);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const line = buffer.toString("utf8").split(/\r?\n/u).findLast(row => row.startsWith("RWMOD_STARTUP "));
    if (!line) return;
    const values = JSON.parse(line.slice("RWMOD_STARTUP ".length));
    if (values && typeof values === "object" && !Array.isArray(values) &&
        Object.entries(values).every(([key, value]) => /^[a-zA-Z]{1,32}$/u.test(key) && Number.isSafeInteger(value) && Number(value) >= 0))
      return values as Record<string, number>;
    return undefined;
  } finally { await file.close(); }
}

async function launchServer(preparation: Awaited<ReturnType<typeof prepareSimulatorSession>>, options: StartSimulatorOptions) {
  const preflight = performance.now();
  const { loaded, simulatorHome, launcher, sources, dependencyHash } = preparation;
  const requestedMap = options.map ?? loaded.config.simulator.defaultMap;
  const map = await resolveSimulatorMap(requestedMap, loaded.config.projectId, sources);
  const seed = options.seed ?? loaded.config.simulator.seed;
  const aiDifficulty = options.aiDifficulty ?? loaded.config.simulator.aiDifficulty;
  const noNukes = options.noNukes ?? loaded.config.simulator.noNukes;
  const projectHash = options.projectHash ?? await scanProjectHash(loaded.configPath);
  checkSnapshotHash(preparation.snapshotProjectHash, projectHash);
  const sessionDirectory = await simulatorSessionDirectory(loaded.configPath);
  const stateRoot = dirname(sessionDirectory);
  const runDirectory = join(stateRoot, "runs");
  await mkdir(runDirectory, { recursive: true });
  const logDirectory = options.recordingDirectory ?? runDirectory;
  await mkdir(logDirectory, { recursive: true });
  const logPath = join(
    logDirectory,
    `start-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.log`,
  );
  if (options.admitWorld) await mkdir(sessionDirectory, { recursive: true });
  const log = await open(logPath, "a");
  const sessionId = options.preparation ? randomBytes(16).toString("hex") : preparation.id;
  const arguments_ = [
    "--server",
    "--project-id",
    loaded.config.projectId,
    "--map",
    map,
    "--seed",
    String(seed),
    "--session-directory",
    sessionDirectory,
    "--session-id",
    sessionId,
  ];
  arguments_.push("--ai-difficulty", aiDifficulty, "--no-nukes", String(noNukes),
    "--requested-map", requestedMap, "--project-hash", projectHash, "--dependency-hash", dependencyHash);
  for (const [id, path] of Object.entries(sources)) arguments_.push("--mod-source", `${id}=${path}`);
  if (options.eventLimitBytes !== undefined) {
    arguments_.push("--event-limit-bytes", String(options.eventLimitBytes));
  }
  if (options.recordingDirectory !== undefined) {
    arguments_.push("--recording-directory", options.recordingDirectory);
  }
  if (options.startPaused === true) arguments_.push("--start-paused");
  if (options.unsafeDev === true) arguments_.push("--unsafe-dev");
  if (options.admitWorld) arguments_.push("--prewarm", String(process.pid));
  const spawning = performance.now();
  const child = spawn(launcher, arguments_, {
    cwd: simulatorHome,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log.fd, log.fd],
  });
  try {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once("spawn", resolveSpawn);
      child.once("error", rejectSpawn);
    });
  } catch (error) {
    throw new SimulatorStartupError(`无法启动仿真器：${error instanceof Error ? error.message : String(error)}`, logPath, await readGuiLog(logPath));
  } finally {
    await log.close();
  }
  if (child.pid === undefined) throw new Error("仿真器进程未返回 PID");
  const waiting = performance.now();
  try { await preparation.retain(child.pid, !!options.preparation); }
  catch (error) { await terminateGuiProcess(child); throw error; }
  let exited = false;
  child.once("exit", (code) => { exited = true; options.onExit?.(code); });
  child.unref();
  let permit: string | undefined;
  let permitWait = 0;
  try {
    if (options.admitWorld) {
      await options.admitWorld();
      permitWait = Math.round(performance.now() - waiting);
      const file = join(sessionDirectory, sessionId + ".go");
      const handle = await open(file, "wx");
      permit = file;
      await handle.close();
    }
    const timeoutMs = options.timeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const session = await readSimulatorSessionSummary(loaded.configPath, sessionId);
      if (session?.compatible === true) {
        if (session.pid !== child.pid) {
          await preparation.retain(session.pid, !!options.preparation);
        }
        const stages = await readStartupStages(logPath).catch(() => undefined);
        return {
          timingMs: {
            ...(stages && { stages }), ...(permit && { permitWait }),
            inputs: options.preparation ? 0 : preparation.inputMs, preflight: Math.round(spawning - preflight),
            spawn: Math.round(waiting - spawning), ready: Math.round(performance.now() - waiting),
          },
          sessionId: session.sessionId,
          opening: session.opening, initialStateHash: session.initialStateHash,
          component: preparation.component,
          inputs: inputSummary(preparation),
          pid: session.pid,
          registrationPath: join(sessionDirectory, `${session.sessionId}.json`),
          logPath,
          map: session.map,
          seed: session.seed,
          ...(session.noNukes === undefined ? {} : { noNukes: session.noNukes }),
          ...(session.aiDifficulty === undefined ? {} : { aiDifficulty: session.aiDifficulty }),
          ...(options.recordingDirectory === undefined
            ? {}
            : { recordingDirectory: options.recordingDirectory }),
        };
      }
      if (exited || child.exitCode !== null) throw new SimulatorStartupError("仿真器在登记会话前退出", logPath, await readGuiLog(logPath));
      await delay(80);
    }
    throw new SimulatorStartupError("等待仿真器登记超时", logPath, await readGuiLog(logPath));
  } catch (error) {
    await terminateGuiProcess(child);
    throw error;
  } finally {
    if (permit) await rm(permit, { force: true }).catch(() => undefined);
  }
}

export async function acquireSimulatorInputLock(root: string, sessionId: string, operation: string) {
  const name = SimulatorSessionIdSchema.parse(sessionId);
  const path = await resolveWritableInsideRoot(root, ".rwmod/simulator/inputs/" + name + ".lock");
  return acquireLockFile(path, operation, true);
}

type RefreshOperation = "sync" | "reload_units" | "quick_reload";
type LoadedProject = Awaited<ReturnType<typeof loadProjectConfig>>;

async function checkRefreshCapability(loaded: LoadedProject, registration: SimulatorSessionRegistration,
  operation: RefreshOperation, timeoutMs?: number) {
  const id = registration.sessionId;
  if (registration.projectId !== loaded.config.projectId) throw new Error("会话不属于当前项目：" + id);
  const status = await openSimulatorSession(registration).execute("status", {}, { timeoutMs: timeoutMs ?? 5000 });
  if (!status.running || status.failed) throw new Error("会话已停止或发生故障：" + id);
  if (operation === "sync" && status.mode === "gui") {
    throw Object.assign(new Error("GUI 不支持完整同步。仅更新单位可用 reload-units 或 quick-reload，增删文件或模组请重启窗口。"),
      { code: "unsupported_request", details: { sessionId: id, mode: status.mode, supported: ["reload_units", "quick_reload"] } });
  }
}

async function preflightRefresh(loaded: LoadedProject, registration: SimulatorSessionRegistration) {
  const id = registration.sessionId;
  const path = await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/inputs/" + id);
  const backup = await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/inputs/" + id + ".old");
  const stage = await resolveWritableInsideRoot(loaded.root, ".rwmod/simulator/inputs/" + id + ".next");
  if (await stat(backup).then(() => true, () => false) && !await stat(path).then(() => true, () => false)) {
    await rename(backup, path);
  }
  const previous = await readSimulatorInputs(loaded.root, id);
  if (!previous.refreshed && registration.dependencyHash && previous.dependencyHash !== registration.dependencyHash)
    throw new Error("输入清单与会话登记不一致，请重启会话：" + id);
  return { registration, previous, path, backup, stage };
}

function refreshError(error: unknown) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error instanceof Error && "code" in error ? String(error.code) : "simulator_refresh_failed",
    ...(error instanceof Error && "details" in error ? { details: error.details } : {}),
  };
}

type PreparedRefresh = Awaited<ReturnType<typeof preflightRefresh>>;

async function applyRefresh(loaded: LoadedProject, local: Awaited<ReturnType<typeof loadSimulatorLocalConfig>>,
  prepared: PreparedRefresh, operation: RefreshOperation, options?: SimulatorExecuteOptions) {
  const { registration, previous, stage, path, backup } = prepared;
  const { sessionId: id } = registration;
  await rm(stage, { recursive: true, force: true });
  const mods = operation === "sync" ? undefined : previous.dependencies.map(dep => dep.id);
  const next = await resolveSimulatorSources(loaded, local, mods, registration);
  const session = openSimulatorSession(registration);
  const hashes = { previousDependencyHash: previous.dependencyHash, nextDependencyHash: next.dependencyHash };
  let sent = false;
  const request = { ...options, onSent() { sent = true; options?.onSent?.(); } };
  let result;
  try {
    result = operation === "sync"
      ? await session.execute("sync", { mods: Object.entries(next.sources).map(([id, path]) => ({ id, path })) }, request)
      : await session.execute(operation, {}, request);
  } catch (error) {
    const failure = refreshError(error);
    if (sent && !(error instanceof SimulatorRemoteError)) {
      // status 不提供当前输入摘要，不能用 Tick 或状态哈希猜测请求已生效。
      const status = await session.execute("status", {}, { timeoutMs: 1000 }).catch(() => undefined);
      throw Object.assign(new Error("引擎未确认输入切换，已保留两版输入，请重启会话"), {
        code: "simulator_refresh_unconfirmed", details: { sessionId: id, ...hashes, tick: status?.tick, failure },
      });
    }
    await rename(path, stage);
    await rename(backup, path);
    await rm(stage, { recursive: true, force: true });
    throw Object.assign(new Error(failure.message), { code: failure.code,
      details: { sessionId: id, ...hashes, inputRestored: true, remote: failure.details } });
  }
  try {
    await rm(backup, { recursive: true, force: true });
  } catch (cause) {
    throw Object.assign(new Error("引擎已确认输入，清理旧快照失败，请重启会话", { cause }),
      { code: "simulator_refresh_cleanup_failed", details: { sessionId: id, ...hashes, result } });
  }
  return { ...result, ...hashes };
}

/** 刷新与引擎读入在同一会话锁内完成，保持稳定根路径以支持快速热加载。 */
export async function refreshSimulatorSession(project: string, localConfigPath: string,
  registration: SimulatorSessionRegistration, operation: RefreshOperation, options?: SimulatorExecuteOptions) {
  const loaded = await loadProjectConfig(project);
  await checkRefreshCapability(loaded, registration, operation, options?.timeoutMs);
  const lock = await acquireSimulatorInputLock(loaded.root, registration.sessionId, operation);
  try {
    const target = await preflightRefresh(loaded, registration);
    return await applyRefresh(loaded, await loadSimulatorLocalConfig(localConfigPath), target, operation, options);
  } finally {
    await lock.release();
  }
}

/** 所有目标都必须通过预检，才可提交一次共享的源码事务。 */
export async function syncSimulatorSessions(project: string, localConfigPath: string, sessionIds: readonly string[], timeoutMs: number) {
  const loaded = await loadProjectConfig(project);
  const local = await loadSimulatorLocalConfig(localConfigPath);
  const started = sessionIds.length ? null : await startSimulatorSession(project, { localConfigPath, timeoutMs, startPaused: true });
  const locks = [];
  try {
    const ids = started ? [started.sessionId] : [...new Set(sessionIds)];
    const registrations = await Promise.all(ids.map(id => readSimulatorSession(project, id)));
    for (const registration of registrations) await checkRefreshCapability(loaded, registration, "sync", timeoutMs);
    const targets = [];
    for (const registration of registrations) {
      locks.push(await acquireSimulatorInputLock(loaded.root, registration.sessionId, "sync"));
      targets.push(await preflightRefresh(loaded, registration));
    }
    const hooks = await syncHooksForSimulator(project);
    const synced = [];
    const failures = [];
    for (const target of targets) {
      const { sessionId } = target.registration;
      try {
        const result = await applyRefresh(loaded, local, target, "sync", { timeoutMs });
        synced.push({ sessionId, result });
      } catch (error) {
        failures.push({ sessionId, ...refreshError(error) });
      }
    }
    const response = { started, synced, ...(hooks ? { hooks } : {}) };
    if (failures.length) throw Object.assign(new Error(failures[0]!.message),
      { code: failures[0]!.code, details: { ...response, failures } });
    return response;
  } catch (error) {
    if (!started) throw error;
    const failure = refreshError(error);
    throw Object.assign(new Error(failure.message), { code: failure.code,
      details: { started, ...(typeof failure.details === "object" ? failure.details : { failure }) } });
  } finally {
    await Promise.all(locks.map(lock => lock.release()));
  }
}
