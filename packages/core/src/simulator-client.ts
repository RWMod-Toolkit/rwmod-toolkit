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

  constructor(private readonly socket: Socket) {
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
      if (!waiter && this.frames.length) return this.fail(new Error("simulator_unexpected_frame"));
      if (waiter === undefined) this.frames.push(frame);
      else waiter.resolve(frame);
    }
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.socket.destroy();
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

function validateRegistration(registrationInput: SimulatorSessionRegistration) {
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
  return registration;
}

export function simulatorTransportMetrics() {
  return {
    requestCount: 0, handshakeCount: 0, sentBytes: 0, receivedBytes: 0, queueMs: 0,
    operations: {} as Record<string, { count: number; elapsedMs: number; sentBytes: number; receivedBytes: number }>,
  };
}

type Metrics = ReturnType<typeof simulatorTransportMetrics>;
interface Connection {
  socket: Socket;
  reader: BoundedFrameReader;
  eventStatus: boolean;
  reusable: boolean;
}

interface Channel {
  tail: Promise<void>;
  connection?: Connection;
  idle?: NodeJS.Timeout;
}
const channels = new Map<string, Channel>();

async function measuredExchange(
  connection: Connection, registration: SimulatorSessionRegistration, type: string, payload: JsonValue,
  metrics?: Metrics, onSent?: () => void,
) {
  const { socket, reader } = connection;
  const started = performance.now();
  const written = socket.bytesWritten;
  const read = socket.bytesRead;
  try {
    return await exchange(socket, reader, registration, type, payload, onSent);
  } finally {
    if (metrics) {
      const op = metrics.operations[type] ??= { count: 0, elapsedMs: 0, sentBytes: 0, receivedBytes: 0 };
      if (type === "handshake") metrics.handshakeCount++;
      else metrics.requestCount++;
      op.count++;
      op.elapsedMs += performance.now() - started;
      op.sentBytes += socket.bytesWritten - written;
      op.receivedBytes += socket.bytesRead - read;
      metrics.sentBytes += socket.bytesWritten - written;
      metrics.receivedBytes += socket.bytesRead - read;
    }
  }
}

async function request(
  channel: Channel, registration: SimulatorSessionRegistration, type: string, payload: JsonValue,
  signal: AbortSignal, onSent?: () => void, metrics?: Metrics,
): Promise<JsonValue> {
  const readOnly = ["status", "ping", "state", "unit", "units", "unit_runtime", "projectiles", "effects"].includes(type)
    || type === "events" && typeof payload === "object" && payload !== null && !("clientId" in payload);
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let connection = channel.connection;
    if (!connection || connection.socket.destroyed) {
      const socket = createConnection({ host: registration.host, port: registration.port });
      socket.setNoDelay(true);
      connection = { socket, reader: new BoundedFrameReader(socket), reusable: false, eventStatus: false };
      channel.connection = connection;
    }
    const { socket } = connection;
    socket.ref();
    const abort = () => socket.destroy(signal.reason instanceof Error ? signal.reason : new Error("请求已取消"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (!connection.reusable) {
        const handshake = await measuredExchange(connection, registration, "handshake", {
          token: registration.token, stepStatus: true, liveStatus: true, eventStatus: true,
          protocolVersion: registration.protocolVersion, schemaHash: registration.schemaHash,
          engineBuildHash: registration.engineBuildHash, gameVersion: registration.gameVersion,
        }, metrics);
        if (!handshake || typeof handshake !== "object" || Array.isArray(handshake)) {
          throw new Error("simulator_handshake_invalid");
        }
        if (Object.keys(handshake).length !== 1 || handshake["accepted"] !== true) {
          for (const field of ["protocolVersion", "schemaHash", "engineBuildHash", "gameVersion"] as const) {
            if (handshake[field] !== registration[field]) throw new Error("simulator_handshake_mismatch");
          }
          connection.reusable = true;
          connection.eventStatus = handshake["eventStatus"] === true;
        }
      }
      signal.throwIfAborted();
      let body = payload;
      const wantsStatus = type === "events" && payload !== null && typeof payload === "object" && "eventStatus" in payload;
      if (wantsStatus && !connection.eventStatus) {
        const { eventStatus: _, ...rest } = payload;
        body = rest;
      }
      const result = await measuredExchange(connection, registration, type, body, metrics, onSent);
      if (type === "events" && result && typeof result === "object") {
        const expected = wantsStatus && connection.eventStatus;
        if (expected !== ("status" in result) || expected !== ("availableCursor" in result))
          throw new Error("simulator_event_status_mismatch");
      }
      return result;
    } catch (error) {
      if (error instanceof SimulatorRemoteError) throw error;
      socket.destroy();
      const disconnected = error instanceof Error && (error.message === "simulator_connection_closed"
        || "code" in error && ["EPIPE", "ECONNRESET"].includes(String(error.code)));
      if (!attempt && readOnly && disconnected && !signal.aborted) continue;
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      if (!connection.reusable) socket.destroy();
      else if (!socket.destroyed) socket.unref();
    }
  }
}

/** 同一登记身份的请求按提交顺序发送。排队、握手和断线续读共用一个期限。 */
export async function sendSimulatorRequest(
  registrationInput: SimulatorSessionRegistration,
  type: string,
  payload: JsonValue,
  timeoutMs = 5_000,
  signal?: AbortSignal,
  onSent?: () => void,
  reuse = false,
  metrics?: Metrics,
): Promise<JsonValue> {
  signal?.throwIfAborted();
  const registration = validateRegistration(registrationInput);
  const key = JSON.stringify(registration);
  const channel: Channel = (reuse && channels.get(key)) || { tail: Promise.resolve() };
  clearTimeout(channel.idle);
  if (reuse) channels.set(key, channel);
  const start = performance.now();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("simulator_request_timeout")), timeoutMs);
  const cancel = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let sent = false;
  const work = channel.tail.then(async () => {
    if (metrics) metrics.queueMs += performance.now() - start;
    return request(channel, registration, type, payload, cancel, () => {
      if (sent) return;
      sent = true;
      onSent?.();
    }, metrics);
  });
  const done = () => {
    if (channel.tail !== tail) return;
    const socket = channel.connection?.socket;
    if (!reuse || !socket || socket.destroyed) {
      socket?.destroy();
      if (reuse) channels.delete(key);
      return;
    }
    channel.idle = setTimeout(() => {
      socket.destroy();
      channels.delete(key);
    }, 20_000).unref();
  };
  const tail = work.then(done, done);
  channel.tail = tail;
  let rejectAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(cancel.reason);
    cancel.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } catch (error) {
    if (error instanceof Error && !(error instanceof SimulatorRemoteError)) {
      const message = error.name === "AbortError" ? "操作已取消" : error.message;
      const details: Record<string, JsonValue> = { sent, operation: type, sessionId: registration.sessionId };
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        for (const field of ["clientId", "clientSequence", "ackCursor", "targetTick", "expectedEpoch",
          "expectedTick", "count", "unitId", "actionId", "queueItemId"]) {
          const value = payload[field];
          if (typeof value === "string" || typeof value === "number") details[field] = value;
        }
      }
      throw Object.assign(new Error(message, { cause: error }), {
        name: error.name, sent, details, code: "code" in error && typeof error.code === "string" ? error.code
          : message === "simulator_request_timeout" ? message : "simulator_request_failed",
      });
    }
    throw error;
  } finally {
    cancel.removeEventListener("abort", rejectAbort!);
    clearTimeout(timer);
  }
}
