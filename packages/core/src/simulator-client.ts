import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { TextDecoder } from "node:util";
import {
  SIMULATOR_GAME_VERSION,
  SIMULATOR_MAX_FRAME_BYTES,
  SIMULATOR_PROTOCOL_VERSION,
  SIMULATOR_SCHEMA_HASH,
  SimulatorRequestSchema,
  SimulatorResponseSchema,
  SimulatorSessionRegistrationSchema,
  type JsonValue,
  type SimulatorSessionRegistration,
} from "@rwmod/schema";

interface FrameWaiter {
  readonly resolve: (frame: string) => void;
  readonly reject: (error: Error) => void;
}

class BoundedFrameReader {
  private readonly chunks: Buffer[] = [];
  private length = 0;
  private readonly frames: string[] = [];
  private readonly waiters: FrameWaiter[] = [];
  private failure: Error | undefined;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(socket: Socket) {
    socket.on("data", (chunk) => this.push(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("simulator_connection_closed")));
  }

  async next(): Promise<string> {
    const frame = this.frames.shift();
    if (frame !== undefined) return frame;
    if (this.failure !== undefined) throw this.failure;
    return new Promise<string>((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private push(chunk: Buffer): void {
    if (this.failure !== undefined) return;
    // PNG 响应经常跨多个 TCP 数据块，只在完整帧到达后拼接一次。
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      this.length += end - start;
      if (this.length > SIMULATOR_MAX_FRAME_BYTES) {
        this.fail(new Error("simulator_frame_too_large"));
        return;
      }
      this.chunks.push(chunk.subarray(start, end));
      if (newline < 0) return;
      start = newline + 1;
      let bytes = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.length);
      this.chunks.length = 0;
      this.length = 0;
      if (bytes.at(-1) === 0x0d) bytes = bytes.subarray(0, -1);
      let frame: string;
      try {
        frame = this.decoder.decode(bytes);
      } catch (error) {
        this.fail(new Error("simulator_frame_invalid_utf8", { cause: error }));
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter === undefined) this.frames.push(frame);
      else waiter.resolve(frame);
    }
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    while (this.waiters.length > 0) this.waiters.shift()?.reject(error);
  }
}

export class SimulatorRemoteError extends Error {
  readonly code: string;
  readonly details: JsonValue | undefined;

  constructor(code: string, message: string, details: JsonValue | undefined) {
    super(message);
    this.name = "SimulatorRemoteError";
    this.code = code;
    this.details = details;
  }
}

async function connect(
  registration: SimulatorSessionRegistration,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  signal?.throwIfAborted();
  const socket = createConnection({ host: registration.host, port: registration.port });
  const abort = (): void => {
    socket.destroy(abortError());
  };
  signal?.addEventListener("abort", abort, { once: true });
  socket.setNoDelay(true);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error("simulator_request_timeout")));
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error): void => {
      socket.off("connect", connected);
      signal?.removeEventListener("abort", abort);
      reject(error);
    };
    const connected = (): void => {
      socket.off("error", failed);
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    socket.once("error", failed);
    socket.once("connect", connected);
  });
  return socket;
}

function abortError(): DOMException {
  return new DOMException("操作已取消", "AbortError");
}

async function writeFrame(socket: Socket, value: unknown): Promise<void> {
  const frame = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(frame, "utf8") > SIMULATOR_MAX_FRAME_BYTES) {
    throw new Error("simulator_frame_too_large");
  }
  await new Promise<void>((resolve, reject) => {
    socket.write(frame, "utf8", (error) => {
      if (error === undefined || error === null) resolve();
      else reject(error);
    });
  });
}

async function exchange(
  socket: Socket,
  reader: BoundedFrameReader,
  registration: SimulatorSessionRegistration,
  type: string,
  payload: JsonValue,
  onSent?: () => void,
): Promise<JsonValue> {
  const id = randomUUID();
  const request = SimulatorRequestSchema.parse({ id, type, sessionId: registration.sessionId, payload });
  await writeFrame(socket, request);
  onSent?.();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await reader.next());
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("simulator_response_invalid_json", { cause: error });
    }
    throw error;
  }
  const response = SimulatorResponseSchema.parse(parsed);
  if (response.id !== id) throw new Error("simulator_response_id_mismatch");
  if (!response.ok) {
    throw new SimulatorRemoteError(response.error.code, response.error.message, response.error.details);
  }
  return response.result;
}

export async function sendSimulatorRequest(
  registrationInput: SimulatorSessionRegistration,
  type: string,
  payload: JsonValue,
  timeoutMs = 5_000,
  signal?: AbortSignal,
  onSent?: () => void,
): Promise<JsonValue> {
  signal?.throwIfAborted();
  const observedProtocol = (registrationInput as { readonly protocolVersion?: unknown }).protocolVersion;
  if (observedProtocol !== SIMULATOR_PROTOCOL_VERSION) {
    throw new Error(
      `simulator_protocol_version_mismatch: 当前工具包要求 ${SIMULATOR_PROTOCOL_VERSION}，`
      + `登记会话为 ${String(observedProtocol)}；请停止旧会话并用同版本模拟器重新启动`,
    );
  }
  const registration = SimulatorSessionRegistrationSchema.parse(registrationInput);
  if (registration.schemaHash !== SIMULATOR_SCHEMA_HASH) {
    throw new Error("simulator_schema_hash_mismatch");
  }
  if (registration.gameVersion !== SIMULATOR_GAME_VERSION) {
    throw new Error("simulator_game_version_mismatch");
  }

  const socket = await connect(registration, timeoutMs, signal);
  const abort = (): void => {
    socket.destroy(abortError());
  };
  signal?.addEventListener("abort", abort, { once: true });
  const reader = new BoundedFrameReader(socket);
  try {
    await exchange(socket, reader, registration, "handshake", {
      token: registration.token,
      stepStatus: true,
      liveStatus: true,
      protocolVersion: registration.protocolVersion,
      schemaHash: registration.schemaHash,
      engineBuildHash: registration.engineBuildHash,
      gameVersion: registration.gameVersion,
    });
    return await exchange(socket, reader, registration, type, payload, onSent);
  } finally {
    signal?.removeEventListener("abort", abort);
    socket.destroy();
  }
}
