import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { link, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { openVisualProject } from "./visual-bridge.js";

const PROTOCOL_VERSION = "visual/1.0" as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_ARTIFACT_BYTES = 512 * 1024 * 1024;
const SERVICE_REGISTRY_DIR = join(tmpdir(), "rwmod-visual", "services");

export interface VisualWorkerOptions {
  readonly projectRoot?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface VisualWorkerRequest {
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly requestId: string;
  readonly type: "handshake" | "request";
  readonly payload: unknown;
}

export interface VisualWorkerResponse {
  readonly protocolVersion?: string;
  readonly requestId?: string;
  readonly type?: string;
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly resultArtifact?: { readonly path?: string; readonly bytes?: number; readonly sha256?: string };
  readonly data?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string; readonly details?: unknown };
  readonly capabilities?: readonly string[];
}

/** 读取 worker 生成的受控临时结果，并在校验后立即清理。 */
export function hydrateVisualWorkerResponse(message: VisualWorkerResponse): VisualWorkerResponse {
  const artifact = message.resultArtifact;
  if (artifact === undefined) return message;
  if (typeof artifact.path !== "string" || !Number.isInteger(artifact.bytes) || (artifact.bytes ?? -1) < 0 || (artifact.bytes ?? 0) > MAX_RESULT_ARTIFACT_BYTES || !/^[0-9a-f]{64}$/u.test(artifact.sha256 ?? "")) {
    throw new VisualExtensionError("RWMOD_VISUAL_RESULT_ARTIFACT_INVALID", "visual worker 临时结果描述无效");
  }
  const temporaryRoot = realpathSync(tmpdir());
  const file = realpathSync(artifact.path);
  const relativePath = relative(temporaryRoot, file);
  const parts = relativePath.split(/[\\/]/u);
  if (isAbsolute(relativePath) || relativePath.startsWith("..") || parts.length !== 2 || !parts[0]?.startsWith("rwmod-visual-result-") || !parts[1]?.endsWith(".json")) {
    throw new VisualExtensionError("RWMOD_VISUAL_RESULT_ARTIFACT_INVALID", "visual worker 临时结果不在受控目录");
  }
  const directory = dirname(file);
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size !== artifact.bytes) throw new VisualExtensionError("RWMOD_VISUAL_RESULT_ARTIFACT_INVALID", "visual worker 临时结果大小不匹配");
    const content = readFileSync(file);
    if (createHash("sha256").update(content).digest("hex") !== artifact.sha256) throw new VisualExtensionError("RWMOD_VISUAL_RESULT_ARTIFACT_INVALID", "visual worker 临时结果哈希不匹配");
    const { resultArtifact: _artifact, ...rest } = message;
    return { ...rest, result: JSON.parse(content.toString("utf8")) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

interface VisualHandshakeResult {
  readonly protocolVersion?: string;
  readonly schemaHash?: string;
  readonly buildHash?: string;
  readonly capabilities?: { readonly protocolVersion?: string; readonly operations?: readonly string[] };
}

export class VisualExtensionError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "VisualExtensionError";
    this.code = code;
    this.details = details;
  }
}

export interface VisualServerProcess {
  readonly serviceId: string;
  readonly projectId?: string;
  readonly projectRoot: string;
  readonly url: string;
  readonly port: number;
}

const visualServers = new Map<string, { readonly process: ReturnType<typeof spawn>; readonly info: VisualServerProcess; readonly ownerId: string }>();
const visualServerStarts = new Map<string, { readonly promise: Promise<VisualServerProcess>; readonly controller: AbortController; waiters: number }>();

function abortError(reason: unknown): Error {
  const error = new Error(reason instanceof Error ? reason.message : "visual 操作已取消");
  error.name = "AbortError";
  return error;
}

async function existingDirectory(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** 在源码、便携包和 RWMOD_VISUAL_HOME 三种布局中查找扩展。 */
export async function resolveVisualExtensionRoot(): Promise<string | undefined> {
  const candidates: string[] = [];
  const configured = process.env["RWMOD_VISUAL_HOME"];
  const hasConfiguredOverride = configured !== undefined && configured.length > 0;
  if (hasConfiguredOverride) {
    const overrideRoot = await existingDirectory(resolve(configured));
    if (overrideRoot !== undefined && ["dist/worker.js", "dist/worker.mjs", "worker.js", "worker.mjs"].some((entry) => existsSync(join(overrideRoot, entry)))) return overrideRoot;
    return undefined;
  }

  let current = resolve(dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 10; depth += 1) {
    candidates.push(join(current, "extensions", "rwmod-visual"));
    candidates.push(join(current, "rwmod-visual"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  current = resolve(process.cwd());
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(join(current, "extensions", "rwmod-visual"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const candidate of [...new Set(candidates)]) {
    const directory = await existingDirectory(candidate);
    if (directory === undefined) continue;
    if (
      existsSync(join(directory, "dist", "worker.js")) ||
      existsSync(join(directory, "dist", "worker.mjs")) ||
      existsSync(join(directory, "worker.js")) ||
      existsSync(join(directory, "worker.mjs"))
    ) {
      return directory;
    }
  }
  return undefined;
}

function workerEntry(root: string): string {
  for (const relativePath of ["dist/worker.js", "dist/worker.mjs", "worker.js", "worker.mjs"]) {
    const candidate = join(root, relativePath);
    if (existsSync(candidate)) return candidate;
  }
  throw new VisualExtensionError(
    "RWMOD_VISUAL_WORKER_MISSING",
    `visual 扩展缺少 worker 入口：${root}`,
  );
}

function writeMessage(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`, "utf8");
}

function responseValue(message: VisualWorkerResponse): unknown {
  if (message.ok === false || message.error !== undefined) {
    const code = message.error?.code ?? "RWMOD_VISUAL_WORKER_ERROR";
    throw new VisualExtensionError(code, message.error?.message ?? "visual worker 返回失败", message.error?.details);
  }
  if (Object.hasOwn(message, "result")) return message.result;
  if (Object.hasOwn(message, "data")) return message.data;
  return message;
}

export interface VisualActivityEventInput {
  readonly kind?: "operation" | "scan";
  readonly phase: "started" | "progress" | "finished" | "error";
  readonly operation: string;
  readonly path?: string;
  readonly status?: "running" | "done" | "error";
  readonly message?: string;
  readonly durationMs?: number;
  readonly counts?: Readonly<Record<string, number>>;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface VisualActivityOptions {
  /** 仅真正修改项目或编辑源码的请求受 GUI 暂停状态约束。 */
  readonly editIntent?: boolean;
}

interface VisualServiceDescriptor {
  readonly serviceId?: unknown;
  readonly projectId?: unknown;
  readonly projectRoot?: unknown;
  readonly url?: unknown;
  readonly port?: unknown;
  readonly pid?: unknown;
  readonly protocolVersion?: unknown;
  readonly schemaHash?: unknown;
  readonly effectEditing?: unknown;
  readonly animationEditing?: unknown;
}

export interface VisualGuiSnapshot {
  readonly id: string;
  readonly createdAt?: string;
  readonly source?: "user" | "agent";
  readonly label?: string;
  readonly mime: "image/png";
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly data: string;
}

async function serviceRegistryPath(projectRoot: string): Promise<string> {
  let canonical = resolve(projectRoot);
  try { canonical = await realpath(canonical); } catch { /* 项目路径错误交给后续能力检查处理。 */ }
  const key = createHash("sha256").update(canonical.replaceAll("\\", "/").toLocaleLowerCase("en"), "utf8").digest("hex");
  return join(SERVICE_REGISTRY_DIR, `${key}.json`);
}

function isLoopbackUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.port.length > 0;
  } catch {
    return false;
  }
}

function processIsRunning(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function visualServiceFor(projectRoot: string, options: { readonly signal?: AbortSignal; readonly requireAvailable?: boolean } = {}): Promise<VisualServiceDescriptor | undefined> {
  options.signal?.throwIfAborted();
  const path = await serviceRegistryPath(projectRoot);
  let descriptor: VisualServiceDescriptor;
  try {
    descriptor = JSON.parse(await readFile(path, "utf8")) as VisualServiceDescriptor;
  } catch {
    return undefined;
  }
  if (typeof descriptor.serviceId !== "string" || typeof descriptor.projectRoot !== "string" || !isLoopbackUrl(descriptor.url)) return undefined;
  if (typeof descriptor.pid === "number" && !processIsRunning(descriptor.pid)) return undefined;
  let canonicalRoot: string;
  let descriptorRoot: string;
  try {
    canonicalRoot = await realpath(resolve(projectRoot));
    descriptorRoot = await realpath(resolve(descriptor.projectRoot));
  } catch {
    return undefined;
  }
  if (canonicalRoot.replaceAll("\\", "/").toLocaleLowerCase("en") !== descriptorRoot.replaceAll("\\", "/").toLocaleLowerCase("en")) return undefined;
  if (descriptor.protocolVersion !== PROTOCOL_VERSION || descriptor.schemaHash !== "rwmod-visual-schema-1.0.0") {
    if (options.requireAvailable) throw new VisualExtensionError("RWMOD_VISUAL_PROTOCOL_MISMATCH", "当前项目已有协议不匹配的 visual 服务；未另启服务替代其共享草稿", { serviceId: descriptor.serviceId, protocolVersion: descriptor.protocolVersion, schemaHash: descriptor.schemaHash });
    return undefined;
  }
  try {
    const timeout = AbortSignal.timeout(750);
    const response = await fetch(`${descriptor.url}/health`, { signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const health = await response.json() as Record<string, unknown>;
    if (health["serviceId"] !== descriptor.serviceId || health["protocolVersion"] !== PROTOCOL_VERSION || (typeof health["projectRoot"] === "string" && health["projectRoot"].replaceAll("\\", "/").toLowerCase() !== canonicalRoot.replaceAll("\\", "/").toLowerCase())) return undefined;
    return { ...descriptor, effectEditing: health["effectEditing"], animationEditing: health["animationEditing"] };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (options.requireAvailable) throw new VisualExtensionError("RWMOD_VISUAL_SERVER_UNAVAILABLE", "已注册的 visual 服务暂不可用；未另启服务或读取磁盘替代共享草稿", { serviceId: descriptor.serviceId, url: descriptor.url, cause: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

function visualSnapshotValue(value: unknown): VisualGuiSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new VisualExtensionError("RWMOD_VISUAL_GUI_SNAPSHOT_INVALID", "visual 服务返回的窗口截图不是对象");
  const item = value as Record<string, unknown>;
  if (typeof item["id"] !== "string" || item["mime"] !== "image/png" || typeof item["width"] !== "number" || typeof item["height"] !== "number" || typeof item["bytes"] !== "number" || typeof item["data"] !== "string") {
    throw new VisualExtensionError("RWMOD_VISUAL_GUI_SNAPSHOT_INVALID", "visual 服务返回的窗口截图字段不完整");
  }
  return item as unknown as VisualGuiSnapshot;
}

/** 读取用户追加截图，或请求当前 GUI 原位生成一张新截图；该只读通道不受暂停编辑状态影响。 */
export async function queryVisualGuiSnapshots(projectRoot: string, action: "capture" | "inbox" = "capture"): Promise<readonly VisualGuiSnapshot[]> {
  const descriptor = await visualServiceFor(projectRoot);
  if (descriptor === undefined || typeof descriptor.serviceId !== "string" || !isLoopbackUrl(descriptor.url)) {
    throw new VisualExtensionError("RWMOD_VISUAL_GUI_NOT_CONNECTED", "当前项目没有可用的 visual GUI 服务");
  }
  const response = action === "capture"
    ? await fetch(`${descriptor.url}/gui-snapshot-request`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-rwmod-client": "agent" },
      body: JSON.stringify({ serviceId: descriptor.serviceId }),
      signal: AbortSignal.timeout(20_000),
    })
    : await fetch(`${descriptor.url}/gui-snapshots`, { headers: { "x-rwmod-client": "agent" }, signal: AbortSignal.timeout(5_000) });
  const body = await response.json() as Record<string, unknown>;
  const errors = Array.isArray(body["errors"]) ? body["errors"] as readonly Record<string, unknown>[] : [];
  if (!response.ok || body["ok"] === false || errors.length > 0) {
    const first = errors[0];
    const extensions = typeof first?.["extensions"] === "object" && first["extensions"] !== null ? first["extensions"] as Record<string, unknown> : undefined;
    throw new VisualExtensionError(typeof extensions?.["code"] === "string" ? extensions["code"] : "RWMOD_VISUAL_GUI_SNAPSHOT_FAILED", typeof first?.["message"] === "string" ? first["message"] : "无法读取 GUI 窗口截图");
  }
  const data = typeof body["data"] === "object" && body["data"] !== null && !Array.isArray(body["data"]) ? body["data"] as Record<string, unknown> : {};
  const raw = action === "capture" ? [data["snapshot"]] : Array.isArray(data["snapshots"]) ? data["snapshots"] : [];
  return raw.filter((item) => item !== undefined).map(visualSnapshotValue);
}

export async function assertVisualAgentActive(projectRoot: string | undefined): Promise<void> {
  if (projectRoot === undefined) return;
  const descriptor = await visualServiceFor(projectRoot);
  if (descriptor === undefined) return;
  try {
    const response = await fetch(`${descriptor.url}/agent-control`, { signal: AbortSignal.timeout(750) });
    if (response.status === 404) return;
    if (!response.ok) return;
    const body = await response.json() as { readonly data?: { readonly paused?: unknown } };
    if (body.data?.paused === true) throw new VisualExtensionError("RWMOD_VISUAL_AGENT_PAUSED", "agent 操作已被 GUI 暂停，请点击恢复后重试");
  } catch (error) {
    if (error instanceof VisualExtensionError) throw error;
  }
}

export async function publishVisualActivity(projectRoot: string | undefined, event: VisualActivityEventInput & { readonly requestId?: string }): Promise<boolean> {
  if (projectRoot === undefined) return false;
  const descriptor = await visualServiceFor(projectRoot);
  if (descriptor === undefined) return false;
  try {
    const response = await fetch(`${descriptor.url}/activity`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-rwmod-client": "agent" },
      body: JSON.stringify({ serviceId: descriptor.serviceId, projectId: descriptor.projectId ?? null, requestId: event.requestId ?? randomUUID(), ...event }),
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return false;
    const body = await response.json() as { readonly ok?: unknown; readonly errors?: readonly unknown[] };
    return body.ok !== false && (body.errors === undefined || body.errors.length === 0);
  } catch {
    return false;
  }
}

export async function runWithVisualActivity<T>(
  projectRoot: string | undefined,
  event: Omit<VisualActivityEventInput, "phase" | "status" | "durationMs" | "message">,
  operation: () => T | Promise<T>,
  options: VisualActivityOptions = {},
): Promise<T> {
  const requestId = randomUUID();
  const startedAt = Date.now();
  if (options.editIntent !== false) {
    try {
      await assertVisualAgentActive(projectRoot);
    } catch (error) {
      await publishVisualActivity(projectRoot, { ...event, requestId, phase: "error", status: "error", durationMs: 0, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
  await publishVisualActivity(projectRoot, { ...event, requestId, phase: "started", status: "running" });
  try {
    const result = await operation();
    await publishVisualActivity(projectRoot, { ...event, requestId, phase: "finished", status: "done", durationMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    await publishVisualActivity(projectRoot, { ...event, requestId, phase: "error", status: "error", durationMs: Date.now() - startedAt, message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function runVisualWorkerProcess(
  method: string,
  payload: unknown,
  options: VisualWorkerOptions = {},
): Promise<unknown> {
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  const root = await resolveVisualExtensionRoot();
  if (root === undefined) {
    throw new VisualExtensionError(
      "RWMOD_VISUAL_EXTENSION_MISSING",
      "未找到 rwmod-visual；请初始化 extensions/rwmod-visual，或设置 RWMOD_VISUAL_HOME",
    );
  }
  const entry = workerEntry(root);
  const requestId = randomUUID();
  const child = spawn(process.execPath, [entry, "--worker"], {
    cwd: options.projectRoot ?? root,
    env: { ...process.env, RWMOD_VISUAL_ROOT: root, RWMOD_VISUAL_CORE: new URL("./visual-bridge.js", import.meta.url).href },
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  return new Promise<unknown>((resolvePromise, rejectPromise) => {
    let settled = false;
    let pendingError: Error | undefined;
    let pending = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const cleanup = (): void => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finishError = (error: Error): void => {
      if (settled || pendingError !== undefined) return;
      pendingError = error;
      try {
        if (method === "pixel-repair" && child.stdin.writable) {
          child.stdin.end('{"type":"cancel"}\n');
          setTimeout(() => { if (child.exitCode === null) child.kill(); }, 2_000).unref();
          return;
        }
        child.kill();
      } catch {
        // 子进程可能已经退出。
      }
    };
    child.stdin.on("error", error => finishError(error));
    const onAbort = (): void => finishError(abortError(options.signal?.reason));
    const timeout = setTimeout(() => {
      finishError(new VisualExtensionError("RWMOD_VISUAL_TIMEOUT", `visual 操作超过 ${timeoutMs}ms，已终止`));
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let handshakeComplete = false;
    const handleLine = (line: Buffer): void => {
      if (settled || pendingError !== undefined || line.length === 0) return;
      if (line.length > MAX_LINE_BYTES) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_OUTPUT_LIMIT", "visual worker 单行输出超过限制"));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.toString("utf8"));
      } catch (error) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual worker 输出了非法 JSONL", error));
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual worker 消息必须是对象"));
        return;
      }
      let message = parsed as VisualWorkerResponse;
      if (message.requestId !== undefined && message.requestId !== requestId) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual worker requestId 不匹配"));
        return;
      }
      if (message.protocolVersion !== undefined && message.protocolVersion !== PROTOCOL_VERSION) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL_MISMATCH", `visual 协议版本不匹配：${message.protocolVersion}`));
        return;
      }
      try { message = hydrateVisualWorkerResponse(message); }
      catch (error) { finishError(error instanceof Error ? error : new Error(String(error))); return; }
      if (message.type === "handshake") {
        if (message.ok === false || message.error !== undefined) {
          try {
            responseValue(message);
          } catch (error) {
            finishError(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }
        if (handshakeComplete) {
          finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual worker 重复发送握手"));
          return;
        }
        const handshake = message.result as VisualHandshakeResult | undefined;
        if (handshake?.protocolVersion !== PROTOCOL_VERSION || handshake.schemaHash !== "rwmod-visual-schema-1.0.0" || typeof handshake.buildHash !== "string" || handshake.capabilities?.protocolVersion !== PROTOCOL_VERSION) {
          finishError(new VisualExtensionError("RWMOD_VISUAL_HANDSHAKE_INVALID", "visual worker 握手缺少匹配的协议、schemaHash、buildHash 或 capabilities", handshake));
          return;
        }
        if (handshake.capabilities.operations !== undefined && !handshake.capabilities.operations.includes(method) && method !== "capabilities") {
          finishError(new VisualExtensionError("RWMOD_VISUAL_CAPABILITY_MISSING", `visual worker 不声明操作能力：${method}`));
          return;
        }
        handshakeComplete = true;
        writeMessage(child, {
          protocolVersion: PROTOCOL_VERSION,
          requestId,
          type: "request",
          payload: { operation: method, input: payload },
        } satisfies VisualWorkerRequest);
        return;
      }
      if (!handshakeComplete) {
        finishError(new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual worker 未先完成握手"));
        return;
      }
      try {
        const result = responseValue(message);
        settled = true;
        cleanup();
        resolvePromise(result);
        child.stdin.end();
      } catch (error) {
        settled = true;
        cleanup();
        try { child.kill(); } catch { /* 子进程可能已退出。 */ }
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const end = pending.indexOf(0x0a);
        if (end < 0) break;
        let line = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
        handleLine(line);
      }
      if (pending.length > MAX_LINE_BYTES) finishError(new VisualExtensionError("RWMOD_VISUAL_OUTPUT_LIMIT", "visual worker 单行输出超过限制"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-32_768);
    });
    child.once("error", (error) => finishError(new VisualExtensionError("RWMOD_VISUAL_START", "无法启动 visual worker", error)));
    child.once("close", (code, signal) => {
      if (settled) return;
      if (pending.length > 0) handleLine(pending);
      if (settled) return;
      const detail = stderr.toString("utf8").trim();
      const suffix = detail.length > 0 ? `：${detail}` : "";
      const error = pendingError ?? new VisualExtensionError(
        "RWMOD_VISUAL_WORKER_EXIT",
        `visual worker 在返回结果前退出（code=${String(code)}, signal=${String(signal)})${suffix}`,
      );
      settled = true;
      cleanup();
      rejectPromise(error);
    });

    const message: VisualWorkerRequest = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      type: "handshake",
      payload: {},
    };
    writeMessage(child, message);
  });
}

export async function runVisualWorker(
  method: string,
  payload: unknown,
  options: VisualWorkerOptions = {},
): Promise<unknown> {
  const payloadRecord = typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined;
  const path = typeof payloadRecord?.["path"] === "string"
    ? payloadRecord["path"] as string
    : undefined;
  const projectRoot = options.projectRoot ?? (typeof payloadRecord?.["project"] === "string" ? payloadRecord["project"] : undefined);
  const sessionRequest = (method === "effect-edit" || method === "animation-edit") && typeof payloadRecord?.["action"] === "string"
    && (path !== undefined || typeof payloadRecord["sessionId"] === "string");
  if (projectRoot !== undefined && (path !== undefined || sessionRequest || method === "pixel-board") && payloadRecord !== undefined && method !== "plan"
    && (sessionRequest || payloadRecord["source"] === undefined)) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
    const input = sessionRequest && payloadRecord["requestId"] === undefined ? { ...payloadRecord, requestId: randomUUID() } : payloadRecord;
    let sent = false;
    try {
      let descriptor = await visualServiceFor(projectRoot, { signal, requireAvailable: true });
      if (descriptor === undefined && sessionRequest) {
        await controlVisualServer("start", projectRoot, method, { open: false, signal });
        descriptor = await visualServiceFor(projectRoot, { signal, requireAvailable: true });
        if (descriptor === undefined) throw new VisualExtensionError("RWMOD_VISUAL_SERVER_UNAVAILABLE", "visual 共享编辑服务启动后无法连接");
      }
      if (descriptor !== undefined) {
        if (sessionRequest) {
          const capability = method === "animation-edit" ? descriptor.animationEditing : descriptor.effectEditing;
          if (capability !== "session/1") throw new VisualExtensionError("RWMOD_VISUAL_CAPABILITY_MISSING", `visual 服务未声明共享${method === "animation-edit" ? "动画" : " Effect"}编辑能力 session/1；未回退到无状态 worker`, { serviceId: descriptor.serviceId, [method === "animation-edit" ? "animationEditing" : "effectEditing"]: capability ?? null });
        }
        signal.throwIfAborted();
        sent = true;
        return await runVisualServiceOperation(descriptor, method, input, signal);
      }
    } catch (error) {
      const retry = { operation: method, path, action: input["action"], sessionId: input["sessionId"], requestId: input["requestId"], previewId: input["previewId"], expectedRevision: input["expectedRevision"], delivery: sent ? "unknown" : "not-sent" };
      if (signal.aborted) {
        const cancelled = new VisualExtensionError(options.signal?.aborted ? "RWMOD_VISUAL_ABORTED" : "RWMOD_VISUAL_TIMEOUT", options.signal?.aborted ? "visual 请求已取消；已发送的事务未自动重放，请保留同一 requestId/previewId 重试" : `visual 请求超过 ${timeoutMs}ms；已发送的事务未自动重放，请保留同一 requestId/previewId 重试`, retry);
        if (options.signal?.aborted) cancelled.name = "AbortError";
        throw cancelled;
      }
      if (error instanceof VisualExtensionError) throw error;
      throw new VisualExtensionError("RWMOD_VISUAL_SERVER_REQUEST_FAILED", "visual 服务请求未确认；未自动重放，请保留同一 requestId/previewId 重试", { ...retry, cause: error instanceof Error ? error.message : String(error) });
    }
  }
  const editIntent = (method === "pixel-board" && !["list","read","sample","preview"].includes(String(payloadRecord?.["action"]))) ||
    ["alpha-clean", "pixel-repair", "import-png"].includes(method) || payloadRecord !== undefined && ((method === "effect-edit" || method === "effect-atlas")
    ? payloadRecord["edit"] !== undefined || payloadRecord["edits"] !== undefined
    : method === "animation-edit" && (["commit", "undo", "redo", "reload", "close"].includes(String(payloadRecord["action"])) || payloadRecord["document"] !== undefined || payloadRecord["source"] !== undefined));
  const details = editIntent
    ? {
      editIntent: true,
      ...(payloadRecord?.["edit"] === undefined ? {} : { edit: payloadRecord["edit"] }),
      ...(payloadRecord?.["edits"] === undefined ? {} : { edits: payloadRecord["edits"] }),
    }
    : undefined;
  return runWithVisualActivity(
    options.projectRoot,
    { operation: method, ...(path === undefined ? {} : { path }), ...(details === undefined ? {} : { details }) },
    async () => {
      if (payloadRecord?.["source"] !== "library" && ["unit", "animate", "effect-preview", "effect-atlas", "effect-trace", "effect-scenario", "motion-review"].includes(method) && projectRoot !== undefined && path !== undefined && /\.(?:ini|template)$/iu.test(path) && payloadRecord !== undefined) {
        const project = await openVisualProject(projectRoot);
        return runVisualWorkerProcess(method, { ...payloadRecord, effectiveConfig: project.unit(path) }, options);
      }
      return runVisualWorkerProcess(method, payload, options);
    },
    { editIntent },
  );
}

function waitForVisualStart<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => rejectPromise(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    operation.then(resolvePromise, rejectPromise).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function runVisualServiceOperation(descriptor: VisualServiceDescriptor, method: string, input: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`${descriptor.url}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rwmod-client": "agent" },
    body: JSON.stringify({ operation: method, input }),
    signal,
  });
  const body = await response.json() as Record<string, unknown>;
  const firstError = Array.isArray(body["errors"]) ? body["errors"][0] as { message?: string; extensions?: { code?: string; details?: unknown } } | undefined : undefined;
  if (firstError !== undefined) throw new VisualExtensionError(firstError.extensions?.code ?? "RWMOD_VISUAL_SERVER_ERROR", firstError.message ?? "visual 服务返回失败", firstError.extensions?.details);
  const data = typeof body["data"] === "object" && body["data"] !== null && !Array.isArray(body["data"]) ? body["data"] as Record<string, unknown> : {};
  const value = typeof body["ok"] === "boolean" ? body : Object.values(data)[0];
  if (typeof value !== "object" || value === null || Array.isArray(value) || typeof (value as Record<string, unknown>)["ok"] !== "boolean") {
    throw new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "visual 服务未返回 visual envelope", { status: response.status });
  }
  const envelope = value as Record<string, unknown>;
  if (!response.ok || envelope["ok"] === false) {
    const error = (envelope["error"] ?? (Array.isArray(envelope["diagnostics"]) ? envelope["diagnostics"][0] : undefined)) as { code?: string; message?: string; details?: unknown } | undefined;
    throw new VisualExtensionError(error?.code ?? "RWMOD_VISUAL_SERVER_ERROR", error?.message ?? `visual 服务返回 HTTP ${response.status}`, error?.details);
  }
  return envelope;
}

function visualServerInfo(descriptor: VisualServiceDescriptor | undefined): VisualServerProcess | undefined {
  return descriptor !== undefined && typeof descriptor.serviceId === "string" && typeof descriptor.projectRoot === "string" && typeof descriptor.url === "string" && typeof descriptor.port === "number"
    ? { serviceId: descriptor.serviceId, projectRoot: descriptor.projectRoot, ...(typeof descriptor.projectId === "string" ? { projectId: descriptor.projectId } : {}), url: descriptor.url, port: descriptor.port }
    : undefined;
}

async function startSharedVisualServer(projectRoot: string, ownerId: string, registryPath: string, signal: AbortSignal): Promise<VisualServerProcess> {
  const lockPath = `${registryPath}.start`;
  const token = randomUUID();
  const candidate = `${lockPath}.${process.pid}.${token}`;
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  await mkdir(SERVICE_REGISTRY_DIR, { recursive: true });
  let acquired = false;
  try {
    const lock = await open(candidate, "wx");
    try { await lock.writeFile(JSON.stringify({ pid: process.pid, token }), "utf8"); } finally { await lock.close(); }
    while (!acquired) {
      signal.throwIfAborted();
      const registered = visualServerInfo(await visualServiceFor(projectRoot, { signal, requireAvailable: true }));
      if (registered !== undefined) return registered;
      try {
        // 先写完整元数据再原子发布，崩溃不会留下无法识别持有者的半个启动锁。
        await link(candidate, lockPath);
        acquired = true;
        await rm(candidate, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let existing: { pid?: unknown; childPid?: unknown; token?: unknown } | undefined;
        const metadata = await readFile(lockPath, "utf8").catch(() => "");
        try { existing = JSON.parse(metadata); } catch { /* 持有者可能刚释放。 */ }
        if (Number.isInteger(existing?.pid) && Number(existing?.pid) > 0 && !processIsRunning(existing?.pid) && !processIsRunning(existing?.childPid)) {
          const current = await readFile(lockPath, "utf8").catch(() => "");
          if (current === metadata) await rm(lockPath, { force: true });
        }
        if (Date.now() >= deadline) throw new VisualExtensionError("RWMOD_VISUAL_SERVER_TIMEOUT", "等待同项目 visual 服务启动超过 120s；未删除活跃进程的启动锁", { lockPath, owner: existing });
        await delay(100, undefined, { signal });
      }
    }
    const existing = visualServerInfo(await visualServiceFor(projectRoot, { signal, requireAvailable: true }));
    if (existing !== undefined) return existing;
    const root = await resolveVisualExtensionRoot();
    if (root === undefined) throw new VisualExtensionError("RWMOD_VISUAL_EXTENSION_MISSING", "未找到 rwmod-visual");
    const entry = workerEntry(root).replace(/worker\.(?:m?js)$/u, "server.js");
    if (!existsSync(entry)) throw new VisualExtensionError("RWMOD_VISUAL_SERVER_MISSING", `visual server 入口不存在：${entry}`);
    signal.throwIfAborted();
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      env: { ...process.env, RWMOD_VISUAL_PROJECT: projectRoot, RWMOD_VISUAL_PROJECT_ID: projectRoot, RWMOD_VISUAL_OPEN: "0", RWMOD_VISUAL_WATCH: "1", RWMOD_VISUAL_CORE: new URL("./visual-bridge.js", import.meta.url).href },
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    let startupError: Error | undefined;
    child.once("error", (error) => { startupError = new VisualExtensionError("RWMOD_VISUAL_START", "无法启动 visual server", error); });
    child.once("exit", (code, signal) => { startupError ??= new VisualExtensionError("RWMOD_VISUAL_SERVER_EXIT", `visual server 启动失败，退出码 ${String(code)}，信号 ${String(signal)}`); });
    try {
      // 发起 CLI 意外退出后仍等待它已启动的服务，不能把正在就绪的子进程当成空状态。
      const lease = await open(candidate, "wx");
      try { await lease.writeFile(JSON.stringify({ pid: process.pid, childPid: child.pid, token }), "utf8"); } finally { await lease.close(); }
      await rename(candidate, lockPath);
      for (;;) {
        signal.throwIfAborted();
        if (startupError !== undefined) throw startupError;
        const descriptor = await visualServiceFor(projectRoot, { signal });
        const info = visualServerInfo(descriptor);
        if (info !== undefined) {
          if (descriptor?.pid !== child.pid) { try { child.kill(); } catch { /* 仅回收本次多余启动。 */ } }
          else {
            visualServers.set(info.serviceId, { process: child, info, ownerId });
            child.once("exit", () => visualServers.delete(info.serviceId));
          }
          return info;
        }
        if (Date.now() >= deadline) throw new VisualExtensionError("RWMOD_VISUAL_SERVER_TIMEOUT", "visual server 启动超过 120s", { pid: child.pid, entry });
        await delay(100, undefined, { signal });
      }
    } catch (error) {
      // 取消与服务就绪同时发生时保留已发布的服务，避免丢失其它调用刚建立的草稿。
      const ready = signal.aborted ? await visualServiceFor(projectRoot) : undefined;
      const info = visualServerInfo(ready);
      if (info !== undefined && ready?.pid === child.pid) {
        visualServers.set(info.serviceId, { process: child, info, ownerId });
        child.once("exit", () => visualServers.delete(info.serviceId));
      } else if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolvePromise) => {
          child.once("close", () => resolvePromise());
          try { if (!child.kill()) resolvePromise(); } catch { resolvePromise(); }
        });
      }
      throw error;
    } finally {
      // 等到服务就绪或失败回收结束，再允许启动它的 CLI 退出。
      child.unref();
    }
  } finally {
    try { await rm(candidate, { force: true }); }
    finally { if (acquired) await rm(lockPath, { force: true }); }
  }
}

export async function controlVisualServer(
  action: "start" | "status" | "stop",
  projectRoot: string,
  ownerId = "default",
  options: { readonly open?: boolean; readonly signal?: AbortSignal } = {},
): Promise<{ readonly servers: readonly VisualServerProcess[]; readonly started?: VisualServerProcess; readonly stopped?: string }> {
  options.signal?.throwIfAborted();
  projectRoot = await realpath(resolve(projectRoot));
  const registered = await visualServiceFor(projectRoot, { ...(options.signal === undefined ? {} : { signal: options.signal }), requireAvailable: action === "start" });
  const matching = [...visualServers.values()].filter((entry) => entry.ownerId === ownerId && entry.info.serviceId === registered?.serviceId);
  const registeredInfo = visualServerInfo(registered);
  const external = registeredInfo !== undefined && !matching.some((entry) => entry.info.serviceId === registeredInfo.serviceId) ? registeredInfo : undefined;
  if (action === "status") return { servers: registeredInfo === undefined ? [] : [registeredInfo] };
  if (action === "stop") {
    for (const entry of matching) {
      try { entry.process.kill(); } catch { /* 已退出 */ }
      visualServers.delete(entry.info.serviceId);
    }
    if (external !== undefined && typeof registered?.pid === "number" && registered.pid !== process.pid) {
      try { process.kill(registered.pid); } catch { /* 已退出 */ }
      return { servers: [], stopped: external.serviceId };
    }
    return { servers: [], ...(matching[0] === undefined ? {} : { stopped: matching[0].info.serviceId }) };
  }
  let info = registeredInfo;
  if (info === undefined) {
    const registryPath = await serviceRegistryPath(projectRoot);
    let pending = visualServerStarts.get(registryPath);
    if (pending?.controller.signal.aborted) {
      await pending.promise.catch(() => undefined);
      options.signal?.throwIfAborted();
      pending = visualServerStarts.get(registryPath);
    }
    if (pending === undefined) {
      const controller = new AbortController();
      pending = { controller, waiters: 0, promise: startSharedVisualServer(projectRoot, ownerId, registryPath, controller.signal).finally(() => visualServerStarts.delete(registryPath)) };
      visualServerStarts.set(registryPath, pending);
    }
    pending.waiters += 1;
    try {
      info = options.signal === undefined ? await pending.promise : await waitForVisualStart(pending.promise, options.signal);
    } finally {
      pending.waiters -= 1;
      if (pending.waiters === 0 && visualServerStarts.get(registryPath) === pending) {
        pending.controller.abort();
        await pending.promise.catch(() => undefined);
      }
    }
  }
  const timeout = AbortSignal.timeout(5_000);
  if (options.open !== false) await runVisualServiceOperation(info, "serve", { action: "start", open: true }, options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]));
  return { servers: [info], started: info };
}
