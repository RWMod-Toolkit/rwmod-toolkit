import { z } from "zod";
import {
  ByteRangeSchema,
  JsonValueSchema,
  RelativePathSchema,
  SchemaVersionSchema,
  Sha256Schema,
} from "./common.js";

export const GameVersionSchema = z
  .object({
    version: z.string().min(1).max(64),
    channel: z.enum(["stable", "legacy", "beta"]),
  })
  .strict();

export const SourceKindSchema = z.enum([
  "wiki",
  "codeTableText",
  "codeTableJson",
  "rwiniPlugin",
  "rustAssistantTables",
  "rwmodCodeTable",
  "xls",
  "tutorial",
  "thirdPartyReconstruction",
  "codegraphSymbol",
  "localReverse",
]);

export const SourceLicenseSchema = z.enum([
  "Apache-2.0",
  "MIT",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "GPL-2.0-only",
  "GPL-3.0-only",
  "AGPL-3.0-only",
  "private",
  "unknown",
]);

export const SourceRecordSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    sourceId: z.string().min(1).max(256),
    kind: SourceKindSchema,
    title: z.string().min(1).max(512),
    location: z.string().min(1).max(4096),
    contentHash: Sha256Schema,
    license: SourceLicenseSchema,
    redistribution: z.enum(["allowed", "metadataOnly", "localOnly"]),
    gameVersions: z.array(GameVersionSchema).min(1),
    trust: z.enum(["untrusted", "semantic", "symbol", "runtime"]),
    metadata: z.record(JsonValueSchema).default({}),
  })
  .strict();

export const FactValueTypeSchema = z.enum([
  "string",
  "boolean",
  "integer",
  "float",
  "logicInteger",
  "logicFloat",
  "time",
  "color",
  "resource",
  "resourceRef",
  "logicBoolean",
  "file",
  "fileList",
  "unitRef",
  "turretRef",
  "projectileRef",
  "effectRef",
  "animationRef",
  "actionRef",
  "sectionRef",
  "keyRef",
  "tagRef",
  "memory",
  "message",
  "unitEvent",
  "spawnUnitList",
  "spawnProjectileList",
  "unknown",
]);

export const FactRecordSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    specId: z.string().min(1).max(512),
    kind: z.enum(["property", "section", "value", "syntax", "behavior", "builtin"]),
    originalIdentifier: z.string().min(1).max(512),
    aliases: z
      .object({
        zh: z.array(z.string().min(1)).default([]),
        en: z.array(z.string().min(1)).default([]),
      })
      .strict(),
    appliesTo: z.array(GameVersionSchema).min(1),
    sectionPatterns: z.array(z.string().min(1)).default([]),
    syntaxContext: z.array(z.string().min(1)).default([]),
    valueType: FactValueTypeSchema,
    defaultValue: JsonValueSchema.optional(),
    constraints: z.array(z.string().min(1)).default([]),
    examples: z
      .object({
        correct: z.array(z.string().min(1)).default([]),
        incorrect: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .default({ correct: [], incorrect: [] }),
    semantics: z
      .object({
        phase: z.string().min(1),
        conditions: z.array(z.string().min(1)).default([]),
        unit: z.string().min(1).optional(),
        description: z.string().min(1),
      })
      .strict(),
    relationships: z
      .array(
        z
          .object({
            kind: z.enum([
              "requires",
              "conflictsWith",
              "overrides",
              "references",
              "reads",
              "writes",
              "usesAsset",
              "compatibleWith",
            ]),
            targetSpecId: z.string().min(1).optional(),
            rawTarget: z.string().min(1).optional(),
          })
          .strict()
          .refine(
            (relationship) =>
              relationship.targetSpecId !== undefined || relationship.rawTarget !== undefined,
            "关联项必须提供 targetSpecId 或 rawTarget",
          ),
      )
      .default([]),
    status: z.enum(["candidate", "conflicted", "reviewed", "confirmed", "rejected", "deprecated"]),
    sourceIds: z.array(z.string().min(1)).min(1),
    evidenceIds: z.array(z.string().min(1)).default([]),
    conflictIds: z.array(z.string().min(1)).default([]),
    reviewDecisionId: z.string().min(1).optional(),
  })
  .strict();

export const EvidenceRecordSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    evidenceId: z.string().min(1).max(256),
    factId: z.string().min(1).max(512),
    sourceId: z.string().min(1).max(256),
    kind: z.enum(["semanticSource", "symbolLocation", "runtimeBehavior"]),
    claim: z.string().min(1),
    supports: z.boolean(),
    confidence: z.number().min(0).max(1),
    excerpt: z.string().max(16_384).optional(),
    excerptHash: Sha256Schema,
    locator: z
      .object({
        path: RelativePathSchema.optional(),
        range: ByteRangeSchema.optional(),
        symbol: z.string().min(1).optional(),
        buildHash: Sha256Schema.optional(),
        sheet: z.string().min(1).optional(),
        row: z.number().int().positive().optional(),
        jsonPointer: z.string().regex(/^(?:\/(?:[^~/]|~[01])*)*$/u).optional(),
      })
      .strict(),
    gameVersions: z.array(GameVersionSchema).min(1),
  })
  .strict();

export const ConflictRecordSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    conflictId: z.string().min(1).max(256),
    factId: z.string().min(1).max(512),
    leftEvidenceId: z.string().min(1),
    rightEvidenceId: z.string().min(1),
    direction: z.enum(["oneWay", "bilateral"]),
    severity: z.enum(["soft", "hard"]),
    status: z.enum(["open", "resolved", "acceptedVersionSplit"]),
    summary: z.string().min(1),
    resolution: z.string().min(1).optional(),
  })
  .strict()
  .refine((record) => record.leftEvidenceId !== record.rightEvidenceId, "冲突两端必须是不同证据");

export const ReviewDecisionSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    decisionId: z.string().min(1).max(256),
    factId: z.string().min(1).max(512),
    decision: z.enum(["approve", "reject", "defer"]),
    reviewer: z.string().min(1).max(256),
    decidedAt: z.string().datetime({ offset: true }),
    rationale: z.string().min(1),
    reviewedInputHash: Sha256Schema,
    selectedEvidenceIds: z.array(z.string().min(1)).min(1).optional(),
    curatedDescription: z.string().min(1).optional(),
    curatedValueType: FactValueTypeSchema.optional(),
  })
  .strict();

export type SourceRecord = z.infer<typeof SourceRecordSchema>;
export type FactRecord = z.infer<typeof FactRecordSchema>;
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;
export type ConflictRecord = z.infer<typeof ConflictRecordSchema>;
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>;

export interface ConfirmationGateResult {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

export function evaluateConfirmationGate(
  fact: FactRecord,
  evidence: readonly EvidenceRecord[],
  conflicts: readonly ConflictRecord[],
  decisions: readonly ReviewDecision[],
): ConfirmationGateResult {
  const linkedEvidence = evidence.filter((item) => item.factId === fact.specId && item.supports);
  const evidenceKinds = new Set(linkedEvidence.map((item) => item.kind));
  const reasons: string[] = [];

  if (!evidenceKinds.has("semanticSource")) {
    reasons.push("缺少语义来源证据");
  }
  if (
    !linkedEvidence.some(
      (item) =>
        item.kind === "symbolLocation" &&
        item.locator.symbol !== undefined &&
        item.locator.buildHash !== undefined,
    )
  ) {
    reasons.push("缺少带构建哈希的当前符号定位证据");
  }
  if (
    !linkedEvidence.some(
      (item) => item.kind === "runtimeBehavior" && item.locator.buildHash !== undefined,
    )
  ) {
    reasons.push("缺少带构建哈希的运行行为证据");
  }
  if (
    conflicts.some(
      (item) =>
        item.factId === fact.specId &&
        item.direction === "bilateral" &&
        item.severity === "hard" &&
        item.status === "open",
    )
  ) {
    reasons.push("存在未解决的双向硬冲突");
  }
  if (!decisions.some((item) => item.factId === fact.specId && item.decision === "approve")) {
    reasons.push("缺少人工批准决定");
  }

  return { allowed: reasons.length === 0, reasons };
}
