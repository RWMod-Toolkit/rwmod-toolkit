import { canonicalJson, SCHEMA_VERSION, type JsonValue } from "@rwmod/schema";
import { CliUsageError } from "./args.js";
import { jsonValue } from "./io.js";

export interface CliSuccess {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly command: string;
  readonly ok: true;
  readonly data: JsonValue;
}

export interface CliFailure {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly command: string;
  readonly ok: false;
  readonly data?: JsonValue;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: JsonValue;
  };
}

export function successEnvelope(command: string, data: unknown): CliSuccess {
  return { schemaVersion: SCHEMA_VERSION, command, ok: true, data: jsonValue(data) };
}

export function failureEnvelope(command: string, error: unknown): CliFailure {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof CliUsageError
      ? error.code
      : error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : "RWMOD_CLI_FAILED";
  const details = error instanceof Error && "details" in error && error.details !== undefined
    ? jsonValue(error.details)
    : undefined;
  const hasRunReport = (command === "sim run" || command === "sim scenario-check") && code === "scenario_batch_failed";
  return {
    schemaVersion: SCHEMA_VERSION,
    command,
    ok: false,
    ...(hasRunReport && details !== undefined ? { data: details } : {}),
    error: { code, message, ...(details === undefined || hasRunReport ? {} : { details }) },
  };
}

export function renderOutput(envelope: CliSuccess | CliFailure, json: boolean): string {
  if (json) return `${canonicalJson(jsonValue(envelope))}\n`;
  if (!envelope.ok) {
    const report = envelope.data === undefined ? "" : `${JSON.stringify(envelope.data, null, 2)}\n`;
    return `错误 [${envelope.error.code}]：${envelope.error.message}\n${report}`;
  }
  return `${JSON.stringify(envelope.data, null, 2)}\n`;
}
