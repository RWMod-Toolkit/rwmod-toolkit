import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { TextDecoder } from "node:util";
import {
  RuntimeProbeMessageSchema,
  type Diagnostic,
  type RuntimeProbeMessage,
} from "@rwmod/schema";
import { scanProject } from "./scan.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

type ProgressMessage = Extract<RuntimeProbeMessage, { readonly type: "progress" }>;
type CapabilitiesMessage = Extract<RuntimeProbeMessage, { readonly type: "capabilities" }>;
type ResultMessage = Extract<RuntimeProbeMessage, { readonly type: "result" }>;

export interface ProbeRunOptions {
  readonly toolkitBuildHash: string;
  readonly expectedCheckerBuildHash?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: ProgressMessage) => void;
}

export interface ProbeRunResult {
  readonly requestId: string;
  readonly checkerBuildHash: string;
  readonly projectHash: string;
  readonly capabilities: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly progress: readonly ProgressMessage[];
}

function limitedEnvironment(allowed: readonly string[]): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function sendMessage(child: ChildProcessWithoutNullStreams, message: RuntimeProbeMessage): void {
  child.stdin.write(`${JSON.stringify(message)}\n`, "utf8");
}

function abortError(reason: unknown): Error {
  const error = new Error(reason instanceof Error ? reason.message : "运行检查已取消");
  error.name = "AbortError";
  return error;
}

export async function runProjectProbe(
  pathOrDirectory: string,
  options: ProbeRunOptions,
): Promise<ProbeRunResult> {
  const index = await scanProject(pathOrDirectory);
  const probe = index.config.probe;
  if (probe === undefined) throw new Error("项目未配置外部检查器 probe");
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  const requestId = randomUUID();
  const handshake = RuntimeProbeMessageSchema.parse({
    type: "handshake",
    protocolVersion: "1.1",
    requestId,
    toolkitBuildHash: options.toolkitBuildHash,
  });
  const child = spawn(probe.command, probe.args, {
    cwd: index.root,
    env: limitedEnvironment(probe.allowedEnvironment),
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  return new Promise<ProbeRunResult>((resolvePromise, rejectPromise) => {
    let settled = false;
    let pendingError: Error | undefined;
    let stdoutPending = Buffer.alloc(0);
    let outputBytes = 0;
    let stderr = Buffer.alloc(0);
    let capabilities: CapabilitiesMessage | undefined;
    let result: ResultMessage | undefined;
    const progress: ProgressMessage[] = [];

    const cleanup = (): void => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error): void => {
      if (settled || pendingError !== undefined) return;
      pendingError = error;
      cleanup();
      child.kill();
    };

    const rejectNow = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };

    const cancel = (reason: string, error: Error): void => {
      try {
        sendMessage(
          child,
          RuntimeProbeMessageSchema.parse({ type: "cancel", requestId, reason }),
        );
      } catch {
        // 进程可能已关闭，仍需执行本地终止。
      }
      fail(error);
    };

    const onAbort = (): void => cancel("用户取消", abortError(options.signal?.reason));
    const timeout = setTimeout(() => {
      cancel(`超过 ${probe.timeoutMs}ms`, new Error(`运行检查超过 ${probe.timeoutMs}ms，已终止`));
    }, probe.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const accountOutput = (length: number): boolean => {
      outputBytes += length;
      if (outputBytes <= probe.maxOutputBytes) return true;
      cancel(
        `输出超过 ${probe.maxOutputBytes} 字节`,
        new Error(`运行检查输出超过 ${probe.maxOutputBytes} 字节限制，已终止`),
      );
      return false;
    };

    const handleMessage = (line: Buffer): void => {
      if (settled || pendingError !== undefined || line.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(line));
      } catch (error) {
        fail(new Error("运行检查器输出了非法 UTF-8 或 JSON Lines 消息", { cause: error }));
        return;
      }
      const validated = RuntimeProbeMessageSchema.safeParse(parsed);
      if (!validated.success) {
        fail(new Error(`运行检查器消息不符合协议：${validated.error.issues[0]?.message ?? "未知错误"}`));
        return;
      }
      const message = validated.data;
      if (message.requestId !== requestId) {
        fail(new Error(`运行检查器返回了不匹配的 requestId：${message.requestId}`));
        return;
      }
      if (message.type === "capabilities") {
        if (capabilities !== undefined || result !== undefined) {
          fail(new Error("运行检查器重复或乱序发送 capabilities"));
          return;
        }
        if (
          options.expectedCheckerBuildHash !== undefined &&
          message.checkerBuildHash !== options.expectedCheckerBuildHash
        ) {
          fail(
            new Error(
              `检查器构建哈希不匹配：期望 ${options.expectedCheckerBuildHash}，实际 ${message.checkerBuildHash}`,
            ),
          );
          return;
        }
        capabilities = message;
        sendMessage(
          child,
          RuntimeProbeMessageSchema.parse({
            type: "start",
            requestId,
            projectId: index.config.projectId,
            root: ".",
            projectHash: index.projectHash,
          }),
        );
        return;
      }
      if (message.type === "progress") {
        if (capabilities === undefined || result !== undefined) {
          fail(new Error("运行检查器在握手前或结果后发送 progress"));
          return;
        }
        progress.push(message);
        options.onProgress?.(message);
        return;
      }
      if (message.type === "result") {
        if (capabilities === undefined || result !== undefined) {
          fail(new Error("运行检查器在握手前或重复发送 result"));
          return;
        }
        if (message.checkerBuildHash !== capabilities.checkerBuildHash) {
          fail(new Error("运行检查结果的 checkerBuildHash 与握手不一致"));
          return;
        }
        if (message.projectHash !== index.projectHash) {
          fail(new Error("运行检查结果的 projectHash 与当前项目不一致，结果已拒绝"));
          return;
        }
        result = message;
        child.stdin.end();
        return;
      }
      fail(new Error(`运行检查器发送了方向错误的消息：${message.type}`));
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (!accountOutput(chunk.length)) return;
      stdoutPending = Buffer.concat([stdoutPending, chunk]);
      for (;;) {
        const lineEnd = stdoutPending.indexOf(0x0a);
        if (lineEnd < 0) break;
        let line = stdoutPending.subarray(0, lineEnd);
        stdoutPending = stdoutPending.subarray(lineEnd + 1);
        if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
        handleMessage(line);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!accountOutput(chunk.length)) return;
      stderr = Buffer.concat([stderr, chunk]);
    });
    child.stdin.on("error", (error) => {
      if (!settled && pendingError === undefined && result === undefined) {
        fail(new Error("无法向运行检查器写入协议消息", { cause: error }));
      }
    });
    child.once("error", (error) => fail(new Error(`无法启动运行检查器：${probe.command}`, { cause: error })));
    child.once("close", (code, signal) => {
      if (settled) return;
      if (pendingError !== undefined) {
        rejectNow(pendingError);
        return;
      }
      if (stdoutPending.length > 0) handleMessage(stdoutPending);
      if (settled) return;
      if (pendingError !== undefined) {
        rejectNow(pendingError);
        return;
      }
      if (result === undefined || capabilities === undefined) {
        const detail = stderr.toString("utf8").trim();
        rejectNow(
          new Error(
            `运行检查器在返回结果前退出（code=${String(code)}, signal=${String(signal)}）${detail.length > 0 ? `：${detail}` : ""}`,
          ),
        );
        return;
      }
      if (code !== 0) {
        rejectNow(new Error(`运行检查器返回非零退出码 ${String(code)}`));
        return;
      }
      settled = true;
      cleanup();
      resolvePromise({
        requestId,
        checkerBuildHash: capabilities.checkerBuildHash,
        projectHash: result.projectHash,
        capabilities: capabilities.capabilities,
        diagnostics: result.diagnostics,
        progress,
      });
    });

    sendMessage(child, handshake);
  });
}
