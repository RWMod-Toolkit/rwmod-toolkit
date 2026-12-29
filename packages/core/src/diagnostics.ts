import { SCHEMA_VERSION, makeStableId, type Diagnostic, type JsonValue } from "@rwmod/schema";
import type { ByteSpan } from "@rwmod/parser";

export function countDiagnosticSources(rows: readonly Diagnostic[]): number {
  return new Set(rows.map(d => JSON.stringify([d.path, d.range?.startByte, d.range?.endByte, d.code, d.severity]))).size;
}

export interface DiagnosticInput {
  readonly projectId: string;
  readonly code: string;
  readonly category: Diagnostic["category"];
  readonly severity: Diagnostic["severity"];
  readonly engineFatal?: boolean;
  readonly message: string;
  readonly path?: string;
  readonly range?: ByteSpan;
  readonly specId?: string;
  readonly existing?: boolean;
  readonly details?: Readonly<Record<string, JsonValue>>;
}

export function createDiagnostic(input: DiagnosticInput): Diagnostic {
  const identity: JsonValue = {
    projectId: input.projectId,
    code: input.code,
    path: input.path ?? null,
    consumerPath: input.details?.["consumerPath"] ?? null,
    section: input.details?.["section"] ?? null,
    key: input.details?.["key"] ?? null,
    startByte: input.range?.startByte ?? null,
    endByte: input.range?.endByte ?? null,
    message: input.message,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    diagnosticId: makeStableId("diagnostic", identity),
    projectId: input.projectId,
    code: input.code,
    category: input.category,
    severity: input.severity,
    engineFatal: input.engineFatal ?? false,
    message: input.message,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.range === undefined ? {} : { range: input.range }),
    ...(input.specId === undefined ? {} : { specId: input.specId }),
    existing: input.existing ?? true,
    details: input.details ?? {},
  };
}
