import { lstat, opendir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  ConflictRecordSchema,
  FactRecordSchema,
  GameVersionSchema,
  ReviewDecisionSchema,
  SCHEMA_VERSION,
  SourceKindSchema,
  SourceLicenseSchema,
  SourceRecordSchema,
  canonicalJson,
  evaluateConfirmationGate,
  makeStableId,
  sha256,
  type ConflictRecord,
  type EvidenceRecord,
  type FactRecord,
  type JsonValue,
  type ReviewDecision,
  type SourceRecord,
} from "@rwmod/schema";
import { z } from "zod";
import { EvidenceJsonlAdapter } from "./adapters/evidence-jsonl.js";
import { IsolatedXlsAdapter } from "./adapters/xls-code-table.js";
import { JsonCodeTableAdapter } from "./adapters/json-code-table.js";
import { RwiniPluginAdapter } from "./adapters/rwini-plugin.js";
import { RustAssistantTablesAdapter } from "./adapters/rust-assistant-tables.js";
import { TextCodeTableAdapter } from "./adapters/text-code-table.js";
import { TextCorpusAdapter } from "./adapters/text-corpus.js";
import { assertAccounting } from "./source.js";
import type {
  AdapterResult,
  IgnoredRecord,
  RejectionRecord,
  SourceAdapter,
  SourceDefinition,
} from "./types.js";

export const SourceDefinitionSchema = z
  .object({
    sourceId: z.string().min(1).max(256),
    kind: SourceKindSchema,
    title: z.string().min(1).max(512),
    path: z.string().min(1).max(4096),
    location: z.string().min(1).max(4096).optional(),
    license: SourceLicenseSchema,
    redistribution: z.enum(["allowed", "metadataOnly", "localOnly"]),
    gameVersions: z.array(GameVersionSchema).min(1),
    trust: z.enum(["untrusted", "semantic", "symbol", "runtime"]),
  })
  .strict();

const LOCAL_ONLY_LICENSES = new Set([
  "GPL-2.0-only",
  "GPL-3.0-only",
  "AGPL-3.0-only",
  "private",
  "unknown",
]);

export interface KnowledgeSnapshot {
  readonly sources: readonly SourceRecord[];
  readonly facts: readonly FactRecord[];
  readonly evidence: readonly EvidenceRecord[];
  readonly conflicts: readonly ConflictRecord[];
  readonly reviews: readonly ReviewDecision[];
  readonly rejections: readonly RejectionRecord[];
  readonly ignored: readonly IgnoredRecord[];
}

const ADAPTERS: readonly SourceAdapter[] = [
  new JsonCodeTableAdapter(),
  new RwiniPluginAdapter(),
  new RustAssistantTablesAdapter(),
  new TextCodeTableAdapter(),
  new IsolatedXlsAdapter(),
  new TextCorpusAdapter(),
  new EvidenceJsonlAdapter(),
];

function validateSourcePolicy(definition: SourceDefinition): void {
  if (
    (LOCAL_ONLY_LICENSES.has(definition.license) || definition.kind === "localReverse") &&
    definition.redistribution !== "localOnly"
  ) {
    throw new Error(
      `来源 ${definition.sourceId} 的许可证/来源类型要求 redistribution=localOnly，当前为 ${definition.redistribution}`,
    );
  }
}

async function hashDirectory(root: string): Promise<string> {
  const entries: { path: string; hash: string }[] = [];
  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    const children = [];
    for await (const child of handle) children.push(child);
    children.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const child of children) {
      if ([".git", ".codegraph", "node_modules"].includes(child.name.toLocaleLowerCase("en"))) continue;
      const path = join(directory, child.name);
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) await walk(path);
      else if (child.isFile()) entries.push({ path: relative(root, path).replaceAll("\\", "/"), hash: sha256(await readFile(path)) });
    }
  }
  await walk(root);
  return sha256(canonicalJson(entries));
}

export async function hashSourcePath(path: string): Promise<string> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`来源根不能是符号链接：${path}`);
  if (info.isDirectory()) return hashDirectory(path);
  if (info.isFile()) return sha256(await readFile(path));
  throw new Error(`不支持的来源类型：${path}`);
}

function adapterFor(definition: SourceDefinition): SourceAdapter {
  const adapter = ADAPTERS.find((candidate) => candidate.kinds.includes(definition.kind));
  if (adapter === undefined) throw new Error(`没有适配器支持来源类型 ${definition.kind}`);
  return adapter;
}

export async function ingestSource(definitionInput: SourceDefinition): Promise<AdapterResult> {
  const definition = SourceDefinitionSchema.parse(definitionInput);
  validateSourcePolicy(definition);
  const ingested = await adapterFor(definition).ingest(definition, await hashSourcePath(definition.path));
  const result: AdapterResult = {
    ...ingested,
    source: SourceRecordSchema.parse({
      ...ingested.source,
      metadata: { ...ingested.source.metadata, accounting: ingested.accounting },
    }),
  };
  assertAccounting(result);
  return result;
}

function factComparable(fact: FactRecord): JsonValue {
  return {
    valueType: fact.valueType,
    ...factComparableWithoutValueType(fact),
  };
}

function factComparableWithoutValueType(fact: FactRecord): Readonly<Record<string, JsonValue>> {
  return {
    semantics: fact.semantics.description,
    constraints: [...fact.constraints],
    defaultValue: fact.defaultValue ?? null,
  };
}

function mergeFactGroup(
  group: readonly FactRecord[],
): { readonly fact: FactRecord; readonly conflicts: readonly ConflictRecord[] } {
  const ordered = [...group].sort((left, right) => {
    const knownType = Number(left.valueType === "unknown") - Number(right.valueType === "unknown");
    if (knownType !== 0) return knownType;
    const source = (left.sourceIds[0] ?? "").localeCompare(right.sourceIds[0] ?? "", "en");
    return source === 0 ? canonicalJson(factComparable(left)).localeCompare(canonicalJson(factComparable(right)), "en") : source;
  });
  const primary = ordered[0];
  if (primary === undefined) throw new Error("无法合并空事实组");
  const declarationGroups = new Map<string, FactRecord[]>();
  for (const fact of ordered) {
    const key = canonicalJson(factComparable(fact));
    declarationGroups.set(key, [...(declarationGroups.get(key) ?? []), fact]);
  }
  const declarations = [...declarationGroups.values()];
  const conflicts: ConflictRecord[] = [];
  for (let index = 1; index < declarations.length; index += 1) {
    const candidate = declarations[index]?.[0];
    if (candidate === undefined) continue;
    const sameExceptValueType =
      canonicalJson(factComparableWithoutValueType(primary)) ===
      canonicalJson(factComparableWithoutValueType(candidate));
    if (
      sameExceptValueType &&
      (primary.valueType === "unknown" || candidate.valueType === "unknown")
    ) {
      continue;
    }
    const hard =
      primary.valueType !== "unknown" &&
      candidate.valueType !== "unknown" &&
      primary.valueType !== candidate.valueType;
    const leftEvidenceId = primary.evidenceIds[0];
    const rightEvidenceId = candidate.evidenceIds[0];
    if (leftEvidenceId === undefined || rightEvidenceId === undefined || leftEvidenceId === rightEvidenceId) continue;
    conflicts.push(
      ConflictRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        conflictId: makeStableId("conflict", {
          factId: primary.specId,
          leftEvidenceId,
          rightEvidenceId,
          left: factComparable(primary),
          right: factComparable(candidate),
        }),
        factId: primary.specId,
        leftEvidenceId,
        rightEvidenceId,
        direction: "bilateral",
        severity: hard ? "hard" : "soft",
        status: "open",
        summary: hard
          ? `来源对 ${primary.originalIdentifier} 的值类型结论不一致`
          : `来源对 ${primary.originalIdentifier} 的语义、约束或默认值不一致`,
      }),
    );
  }

  const aliasesZh = [...new Set(ordered.flatMap((fact) => fact.aliases.zh))].sort();
  const aliasesEn = [...new Set(ordered.flatMap((fact) => fact.aliases.en))].sort();
  const sourceIds = [...new Set(ordered.flatMap((fact) => fact.sourceIds))].sort();
  const evidenceIds = [...new Set(ordered.flatMap((fact) => fact.evidenceIds))].sort();
  const constraints = [...new Set(ordered.flatMap((fact) => fact.constraints))].sort();
  const correctExamples = [...new Set(ordered.flatMap((fact) => fact.examples.correct))].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  const incorrectExamples = [...new Set(ordered.flatMap((fact) => fact.examples.incorrect))].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  const conflictIds = conflicts.map((conflict) => conflict.conflictId).sort();
  const fact = FactRecordSchema.parse({
    ...primary,
    aliases: { zh: aliasesZh, en: aliasesEn },
    constraints,
    examples: { correct: correctExamples, incorrect: incorrectExamples },
    sourceIds,
    evidenceIds,
    conflictIds,
    status: conflicts.length > 0 ? "conflicted" : "candidate",
  });
  return { fact, conflicts };
}

export function factReviewHash(
  fact: FactRecord,
  evidence: readonly EvidenceRecord[],
  conflicts: readonly ConflictRecord[],
): string {
  return sha256(
    canonicalJson({
      fact: JSON.parse(JSON.stringify(fact)) as JsonValue,
      evidence: evidence
        .filter((item) => item.factId === fact.specId)
        .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId, "en"))
        .map((item) => JSON.parse(JSON.stringify(item)) as JsonValue),
      conflicts: conflicts
        .filter((item) => item.factId === fact.specId)
        .sort((left, right) => left.conflictId.localeCompare(right.conflictId, "en"))
        .map((item) => JSON.parse(JSON.stringify(item)) as JsonValue),
    }),
  );
}

function applyReviews(
  facts: readonly FactRecord[],
  evidence: readonly EvidenceRecord[],
  conflicts: readonly ConflictRecord[],
  reviews: readonly ReviewDecision[],
): readonly FactRecord[] {
  return facts.map((fact) => {
    const matchingReviews = reviews.filter(
      (review) =>
        review.factId === fact.specId &&
        review.reviewedInputHash === factReviewHash(fact, evidence, conflicts),
    );
    const latest = [...matchingReviews].sort((left, right) => left.decidedAt.localeCompare(right.decidedAt, "en")).at(-1);
    if (latest?.decision === "reject") {
      return FactRecordSchema.parse({ ...fact, status: "rejected", reviewDecisionId: latest.decisionId });
    }
    if (latest?.decision !== "approve") return fact;
    const selectedEvidence = (latest.selectedEvidenceIds ?? []).map((evidenceId) => {
      const item = evidence.find((candidate) => candidate.evidenceId === evidenceId);
      if (item === undefined || item.factId !== fact.specId) {
        throw new Error(`审核 ${latest.decisionId} 选择了不属于 ${fact.specId} 的证据：${evidenceId}`);
      }
      return item;
    });
    if (selectedEvidence.length > 1 && latest.curatedDescription === undefined) {
      throw new Error(`审核 ${latest.decisionId} 选择多条证据时必须提供综合说明`);
    }
    const description = latest.curatedDescription ?? selectedEvidence[0]?.claim ?? fact.semantics.description;
    const curated = FactRecordSchema.parse({
      ...fact,
      valueType: latest.curatedValueType ?? fact.valueType,
      semantics: { ...fact.semantics, description },
    });
    const gate = evaluateConfirmationGate(curated, evidence, conflicts, matchingReviews);
    return FactRecordSchema.parse({
      ...curated,
      status: gate.allowed ? "confirmed" : "reviewed",
      reviewDecisionId: latest.decisionId,
    });
  });
}

export async function ingestSources(
  definitions: readonly SourceDefinition[],
  reviewsInput: readonly ReviewDecision[] = [],
): Promise<KnowledgeSnapshot> {
  const ids = new Set<string>();
  for (const definition of definitions) {
    if (ids.has(definition.sourceId)) throw new Error(`来源 ID 重复：${definition.sourceId}`);
    ids.add(definition.sourceId);
  }
  const results: AdapterResult[] = [];
  for (const definition of [...definitions].sort((left, right) => left.sourceId.localeCompare(right.sourceId, "en"))) {
    results.push(await ingestSource(definition));
  }
  const factsById = new Map<string, FactRecord[]>();
  for (const fact of results.flatMap((result) => result.facts)) {
    factsById.set(fact.specId, [...(factsById.get(fact.specId) ?? []), fact]);
  }
  const mergedFacts: FactRecord[] = [];
  const conflicts: ConflictRecord[] = [];
  for (const specId of [...factsById.keys()].sort((left, right) => left.localeCompare(right, "en"))) {
    const merged = mergeFactGroup(factsById.get(specId) ?? []);
    mergedFacts.push(merged.fact);
    conflicts.push(...merged.conflicts);
  }
  const evidence = results
    .flatMap((result) => result.evidence)
    .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId, "en"));
  const reviews = reviewsInput.map((review) => ReviewDecisionSchema.parse(review)).sort((left, right) =>
    left.decisionId.localeCompare(right.decisionId, "en"),
  );
  return {
    sources: results.map((result) => result.source).sort((left, right) => left.sourceId.localeCompare(right.sourceId, "en")),
    facts: applyReviews(mergedFacts, evidence, conflicts, reviews),
    evidence,
    conflicts: conflicts.sort((left, right) => left.conflictId.localeCompare(right.conflictId, "en")),
    reviews,
    rejections: results
      .flatMap((result) => result.rejections)
      .sort((left, right) => left.rejectionId.localeCompare(right.rejectionId, "en")),
    ignored: results
      .flatMap((result) => result.ignored)
      .sort((left, right) => `${left.sourceId}\0${left.locator}`.localeCompare(`${right.sourceId}\0${right.locator}`, "en")),
  };
}
