import { loadHooks, recordHookRestore, type HookTrigger, type HookContext } from "./hook-registry.js";
import { deriveHooks, publishHookResults, publishHooks, sealHooks, verifyHooks, type HookReport } from "./hook-engine.js";
import { blocked } from "./hook-selectors.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, posix } from "node:path";
import {
  applyTextEdits,
  createSectionEdit,
  findProperties,
  parseRwmod,
  removeEmptySectionEdit,
  removePropertyEdit,
  removeSectionEdits,
  renderDocument,
  selectOccurrence,
  setPropertyEdit,
  type CstNode,
  type PropertyNode,
  type PropertySelector,
  type RwmodDocument,
  type SectionNode,
  type TextEdit,
} from "@rwmod/parser";
import { ensureOfficialKnowledgeDatabase, KnowledgeStore, readRecipe } from "@rwmod/kb";
import {
  ChangePlanSchema,
  ConfigCandidateSchema,
  ProjectConfigSchema,
  SCHEMA_VERSION,
  canonicalJson,
  makeStableId,
  sha256,
  type ChangeOperation,
  type ChangePlan,
  type Diagnostic,
  type JsonValue,
  type ProjectConfig,
} from "@rwmod/schema";
import {
  createHistorySnapshot,
  finishHistoryTransaction,
  findAppliedChangeTransaction,
  readHistoryManifest,
  readHistoryContents,
  restoreHistoryEntries,
  type HistoryManifest,
} from "./history.js";
import { normalizeMutableProjectPath, normalizeRelativePath, pathKey, resolveWritableInsideRoot } from "./paths.js";
import { fileInheritance } from "./analysis.js";
import { isLoadableEntry, resolveEffective } from "./effective.js";
import { scanProject } from "./scan.js";
import { isConfigCandidatePath } from "./pack.js";
import { acquireProjectLock } from "./project-lock.js";
import { loadProjectConfig } from "./config.js";
import { assertGraphBridgeEvidence } from "./graph-bridge.js";
import { assertVisualAgentActive } from "./visual-client.js";
import { lineDiff } from "./change-diff.js";
import { mapRecipe, unitKey } from "./recipe.js";
import { editListValue, type ListEdit } from "./value-list.js";
import type { EffectiveProperty, IndexedConfigFile, ProjectIndex, ProjectReference, ProjectSymbolKind, ProjectSymbol } from "./types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const sourceDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MONITORED_CATEGORIES = new Set<Diagnostic["category"]>(["syntax", "type", "reference", "asset", "security", "compatibility"]);
const PROJECT_CONFIG_PATH = "rwmod.config.json";
const CHANGE_ENTITY_PREFIXES: readonly [string, ProjectSymbolKind][] = [
  ["hiddenAction_", "action"],
  ["projectile_", "projectile"],
  ["animation_", "animation"],
  ["turret_", "turret"],
  ["action_", "action"],
  ["effect_", "effect"],
  ["leg_", "leg"],
  ["arm_", "arm"],
  ["attachment_", "attachment"],
];

export type ExplicitChangeAction = "bulkRename" | "binaryOverwrite" | "versionMigration" | "globalTemplate";

export interface CreateChangePlanInput {
  readonly intent: string;
  readonly operations: readonly ChangeOperation[];
  /** 视觉产物计划需要先分配文件系统安全的 planId，再写入 artifact。 */
  readonly planId?: string;
  readonly createdAt?: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface PrepareChangePlanOptions {
  readonly signal?: AbortSignal;
}

export class ChangePreflightError extends Error {
  readonly code = "RWMOD_CHANGE_PREFLIGHT_FAILED";
  constructor(readonly details: Readonly<Record<string, unknown>> & { readonly failure?: string }) {
    super(details.failure ?? "变更计划预检发现新增错误");
  }
}

export class ChangeApplyError extends Error {
  readonly code = "RWMOD_CHANGE_APPLY_FAILED";
  constructor(readonly details: unknown) {
    super("变更计划应用失败");
  }
}

export interface ApplyChangeResult {
  readonly applied: boolean;
  readonly rolledBack: boolean;
  readonly transactionId: string;
  readonly changedPaths: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly regressions: readonly Diagnostic[];
  readonly projectHash: string;
  readonly failure?: string;
}

export interface ApplyChangeOptions {
  readonly authorizedPlanHash?: string;
  readonly actor?: "user" | "agent";
}

export interface RestoreHistoryOptions {
  readonly actor?: "user" | "agent";
}

export interface KnowledgeValidationEvidence extends Readonly<Record<string, JsonValue>> {
  readonly section: string;
  readonly key: string;
  readonly specIds: string[];
  readonly statuses: string[];
}

export interface RestoreHistoryResult {
  readonly restoredTransactionId: string;
  readonly safetySnapshotId: string;
  readonly projectHash: string;
  readonly diagnostics: readonly Diagnostic[];
}

interface StagingContext {
  readonly index: ProjectIndex;
  readonly staged: Map<string, Uint8Array | null>;
  readonly originalHashes: Map<string, string | null>;
  readonly metrics: { configParses: number; reusedDocuments: number; propertyBatches: number; baselineReads: number; candidateScans: number };
  readonly explicitActions: ReadonlySet<string>;
  readonly planId: string;
}

interface ReferenceSelector {
  readonly path: string;
  readonly selector: Required<Pick<PropertySelector, "section" | "key" | "occurrence">>;
  readonly references: readonly ProjectReference[];
}

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function equalName(left: string, right: string): boolean {
  return left.normalize("NFC").toLocaleLowerCase("en") === right.normalize("NFC").toLocaleLowerCase("en");
}

function normalizeTemplateContent(content: string): string {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lf = withoutBom.replace(/\r\n?/gu, "\n");
  return lf.endsWith("\n") ? lf : `${lf}\n`;
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

function planPayload(plan: ChangePlan): JsonValue {
  const { planHash: _planHash, ...payload } = plan;
  return asJsonValue(payload);
}

export function computeChangePlanHash(plan: ChangePlan): string {
  return sha256(canonicalJson(planPayload(plan)));
}

export function createChangePlan(index: ProjectIndex, input: CreateChangePlanInput): ChangePlan {
  const createdAt = input.createdAt ?? new Date().toISOString();
  validateAtomicOperations(input.operations);
  const graphBridge = input.metadata?.["graphBridge"];
  if (graphBridge !== undefined) {
    if (!Array.isArray(graphBridge)) throw new Error("ChangePlan metadata.graphBridge 必须是数组");
    assertGraphBridgeEvidence(index, graphBridge);
  }
  const impacts = templateImpacts(index, input.operations);
  validateGlobalTemplateIntent(index, input.operations, impacts, explicitActionsFromMetadata(input.metadata));
  const projectEvidence = changeProjectEvidence(index, input.operations);
  const planId = input.planId ?? makeStableId("change-plan", {
    projectId: index.config.projectId,
    baseProjectHash: index.projectHash,
    createdAt,
    intent: input.intent,
    operations: asJsonValue(input.operations),
  });
  const provisional = ChangePlanSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId,
    projectId: index.config.projectId,
    baseProjectHash: index.projectHash,
    planHash: "0".repeat(64),
    createdAt,
    intent: input.intent,
    operations: input.operations,
    baselineDiagnostics: index.diagnostics,
    metadata: {
      ...(input.metadata ?? {}),
      ...(impacts.length === 0 ? {} : { templateImpact: impacts }),
      ...(projectEvidence.length === 0 ? {} : { projectEvidence }),
    },
  });
  return ChangePlanSchema.parse({ ...provisional, planHash: computeChangePlanHash(provisional) });
}

function preflightFailure(stage: string, error: unknown, changedPaths: readonly string[] = []): ChangePreflightError {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return new ChangePreflightError({
    ok: false, stage, changedPaths, files: [], diagnostics: [], regressions: [],
    failure: error instanceof Error ? error.message : String(error),
    ...(error instanceof StageOperationError ? error.details : {}),
  });
}

async function stageInput(index: ProjectIndex, input: CreateChangePlanInput, options: PrepareChangePlanOptions) {
  options.signal?.throwIfAborted();
  const knowledgeEvidence = await validateChangeOperationsAgainstKnowledge(index, input.operations).catch((error: unknown) => {
    throw preflightFailure("knowledge", error);
  });
  options.signal?.throwIfAborted();
  let plan: ChangePlan;
  try {
    plan = createChangePlan(index, {
      ...input,
      metadata: { ...(input.metadata ?? {}), knowledgeEvidence: [...knowledgeEvidence] },
    });
  } catch (error) {
    throw preflightFailure("validation", error);
  }
  const context = await stageChangePlan(index, plan).catch((error: unknown) => {
    throw preflightFailure("staging", error);
  });
  return { plan, context };
}

export async function prepareChangePlan(
  index: ProjectIndex,
  input: CreateChangePlanInput,
  options: PrepareChangePlanOptions = {},
): Promise<ChangePlan> {
  if (input.metadata?.["hooks"] !== undefined) blocked("metadata.hooks 仅由计划准备器生成");
  const initial = await stageInput(index, input, options);
  const changedPaths = [...initial.context.staged.keys()].sort((a, b) => a.localeCompare(b, "en"));
  const { context } = initial;
  const candidate = await scanProject(index.configPath, {
    baseline: index,
    overlay: context.staged,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }).catch((error: unknown) => {
    throw preflightFailure("candidate", error, changedPaths);
  });
  const ctx = await loadHooks(index, "plan", candidate);
  if (!ctx?.rules.length) return finalizePlan(index, initial, candidate);
  const result = await deriveHooks(index, candidate, input.operations, context.staged, ctx, "plan", options.signal);
  if (result.report.derived.some((e) => isAllUnitsTemplate(e.path)) && !explicitActions(initial.plan).has("globalTemplate"))
    blocked("钩子写入全局模板需要 globalTemplate 明确授权");
  const staged = result.report.derived.length
    ? await stageInput(
        index,
        { ...input, planId: initial.plan.planId, createdAt: initial.plan.createdAt, operations: result.operations },
        options,
      )
    : initial;
  return finalizePlan(index, staged, result.candidate, { ctx, ...result });
}

export async function prepareHookSync(index: ProjectIndex, event: Exclude<HookTrigger, "plan"> = "sync", signal?: AbortSignal,
  options: { full?: boolean; publishUnchanged?: boolean } = {}) {
  const ctx = await loadHooks(index, event);
  if (!ctx?.rules.length) return { status: "noChange" as const, changedPaths: [], auto: false };
  const last = ctx.registry.last;
  if (event === "watch" && last?.projectHash === index.projectHash && last.inputs === ctx.inputs &&
      (last.restored || ctx.rules.every(item => last.checked?.includes(item.rule.id)))) {
    return {
      status: "noChange" as const,
      changedPaths: [],
      auto: false,
      reason: last.restored ? "restored" : "ownTransaction",
    };
  }
  const result = await deriveHooks(index, index, [], new Map(), ctx, event, signal, options.full);
  if (result.report.derived.some((e) => isAllUnitsTemplate(e.path))) blocked("全局模板需在普通计划中显式授权 globalTemplate");
  const auto = event !== "check" && ctx.rules.every((item) => item.rule.kind === "check" || item.binding.auto.includes(event));
  if (event === "check" && !result.operations.length && !result.report.complete) {
    return { status: "incomplete" as const, changedPaths: [], auto: false, report: result.report,
      message: "外部程序及其下游未核验，可在已信任的环境中运行 hooks sync --preview-only" };
  }
  if (!result.operations.length) {
    if (event !== "check" && options.publishUnchanged && result.report.complete) {
      signal?.throwIfAborted();
      await publishHookResults(index, ctx, result.report);
    }
    return { status: "noChange" as const, changedPaths: [], auto, report: result.report };
  }
  const staged = await stageInput(index, { intent: "同步项目派生配置", operations: result.operations }, signal ? { signal } : {});
  const plan = await finalizePlan(index, staged, result.candidate, { ctx, ...result });
  return {
    status: "planned" as const,
    auto,
    changedPaths: [...staged.context.staged.keys()].sort(),
    report: result.report,
    plan,
  };
}

async function finalizePlan(
  index: ProjectIndex,
  { plan, context }: Awaited<ReturnType<typeof stageInput>>,
  candidate: ProjectIndex,
  hooks?: { ctx: HookContext; report: HookReport; overlay: ReadonlyMap<string, Uint8Array | null> },
) {
  if (hooks) {
    const expected = hooks.overlay;
    if (
      expected.size !== context.staged.size ||
      [...expected].some(([path, value]) => {
        const actual = context.staged.get(path);
        return (
          actual === undefined || (value === null || actual === null ? actual !== value : !Buffer.from(value).equals(actual))
        );
      })
    )
      blocked("钩子合并后重放与候选内容不一致");
  }
  const changedPaths = [...context.staged.keys()].sort((a, b) => a.localeCompare(b, "en"));
  let failure: string | undefined;
  try {
    validateInlineEquivalence(index, candidate, plan.operations);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const filesByPath = new Map(candidate.configFiles.map((file) => [file.path, file]));
  const withSection = (diagnostic: Diagnostic): Diagnostic => {
    if (!diagnostic.path || !diagnostic.range || diagnostic.details["section"]) return diagnostic;
    const start = diagnostic.range.startByte;
    const node = filesByPath
      .get(diagnostic.path)
      ?.document.nodes.findLast((node): node is SectionNode => node.kind === "section" && node.range.startByte <= start);
    return node === undefined ? diagnostic : { ...diagnostic, details: { ...diagnostic.details, section: node.name } };
  };
  const regressions = regressionDiagnostics(index.diagnostics, candidate.diagnostics).map(withSection);
  const preflight = {
    ok: regressions.length === 0 && failure === undefined,
    ...(failure === undefined ? (regressions.length === 0 ? {} : { stage: "regression" }) : { failure, stage: "equivalence" }),
    changedPaths,
    files: await Promise.all(changedPaths.map((path) => describeStagedFile(context, path))),
    ...summarizeChangeDiagnostics(index.diagnostics, candidate.diagnostics),
    diagnostics: markExistingDiagnostics(index.diagnostics, candidate.diagnostics)
      .filter((diagnostic) => !diagnostic.existing)
      .map(withSection),
    regressions,
    projectHash: candidate.projectHash,
    stagingMetrics: {
      ...context.metrics,
      candidateScans: context.metrics.candidateScans + (hooks?.report.event === "plan" || !hooks ? 1 : 0) + (hooks?.report.scans ?? 0),
    },
  };
  if (!preflight.ok) throw new ChangePreflightError(preflight);
  const finalized: ChangePlan = { ...plan, metadata: { ...plan.metadata, preflight: asJsonValue(preflight) } };
  if (hooks) finalized.metadata["hooks"] = sealHooks(hooks.ctx, finalized, hooks.report);
  return ChangePlanSchema.parse({ ...finalized, planHash: computeChangePlanHash(finalized) });
}

function explicitActions(plan: ChangePlan): ReadonlySet<string> {
  return explicitActionsFromMetadata(plan.metadata);
}

function explicitActionsFromMetadata(metadata: Readonly<Record<string, JsonValue>> | undefined): ReadonlySet<string> {
  const value = metadata?.["explicitActions"];
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

interface TemplateImpact {
  readonly path: string;
  readonly directConsumers: number;
  readonly shadowedConsumers: number;
  readonly shadowingTemplates: readonly string[];
}

function isAllUnitsTemplate(path: string): boolean {
  return posix.basename(normalizeRelativePath(path)).toLocaleLowerCase("en") === "all-units.template";
}

function directoryContains(directory: string, path: string): boolean {
  return directory === "." || path === directory || path.startsWith(`${directory}/`);
}

function templateImpacts(index: ProjectIndex, operations: readonly ChangeOperation[]): readonly TemplateImpact[] {
  const paths = [...new Set(operations.flatMap((operation) =>
    "path" in operation && operation.path !== undefined && isAllUnitsTemplate(operation.path) ? [normalizeRelativePath(operation.path)] : [],
  ))].sort((left, right) => left.localeCompare(right, "en"));
  const implicitByUnit = new Map(
    index.references
      .filter((reference) => reference.kind === "fileInherits" && reference.propertyKey === "@all-units.template")
      .map((reference) => [pathKey(reference.path), reference.target]),
  );
  return paths.map((path) => {
    const directory = posix.dirname(path);
    const exists = indexedConfig(index, path) !== undefined;
    const direct = new Set<string>();
    const shadowed = new Set<string>();
    const shadowingTemplates = new Set<string>();
    for (const file of index.configFiles) {
      if (extname(file.path).toLocaleLowerCase("en") !== ".ini" || !directoryContains(directory, posix.dirname(file.path))) continue;
      const inherited = implicitByUnit.get(pathKey(file.path));
      if (inherited !== undefined && pathKey(inherited) === pathKey(path)) {
        direct.add(pathKey(file.path));
      } else if (
        inherited !== undefined &&
        isAllUnitsTemplate(inherited) &&
        directoryContains(directory, posix.dirname(inherited))
      ) {
        shadowed.add(pathKey(file.path));
        shadowingTemplates.add(inherited);
      } else if (!exists) {
        direct.add(pathKey(file.path));
      }
    }
    return {
      path,
      directConsumers: direct.size,
      shadowedConsumers: shadowed.size,
      shadowingTemplates: [...shadowingTemplates].sort((left, right) => left.localeCompare(right, "en")),
    };
  });
}

function validateGlobalTemplateIntent(
  index: ProjectIndex,
  operations: readonly ChangeOperation[],
  impacts: readonly TemplateImpact[],
  explicit: ReadonlySet<string>,
): void {
  if (explicit.has("globalTemplate")) return;
  const deletesGlobalTemplate = operations.some(
    (operation) =>
      (operation.kind === "deleteConfigFile" || operation.kind === "inlineDirectoryTemplate" ||
        (operation.kind === "replaceConfigFile" && operation.content === null)) &&
      isAllUnitsTemplate(operation.path),
  );
  const createsGlobalTemplate = operations.some(
    (operation) => (operation.kind === "writeTemplate" || operation.kind === "replaceConfigFile") &&
      isAllUnitsTemplate(operation.path) && indexedConfig(index, operation.path) === undefined,
  );
  if (createsGlobalTemplate || deletesGlobalTemplate || impacts.some((impact) => impact.shadowedConsumers > 0)) {
    throw new Error(
      "all-units.template 会隐式影响目录内单位；给单位应用模板请设置 [core] copyFrom:模板A,模板B。" +
      "只有明确需要目录全局继承时，才在 metadata.explicitActions 中加入 globalTemplate",
    );
  }
}

function validateAtomicOperations(operations: readonly ChangeOperation[]): void {
  if (operations.some((operation) => operation.kind === "inlineDirectoryTemplate") && operations.length !== 1) {
    throw new Error("inlineDirectoryTemplate 必须作为计划中的唯一原子操作");
  }
}

interface ProjectChangeEvidence extends Readonly<Record<string, JsonValue>> {
  readonly path: string;
  readonly inheritanceOrder: string[];
  readonly incomingReferences: number;
  readonly outgoingReferences: number;
}

function changeProjectEvidence(
  index: ProjectIndex,
  operations: readonly ChangeOperation[],
): readonly ProjectChangeEvidence[] {
  const paths = [...new Set(operations.flatMap((operation) =>
    "path" in operation && operation.path !== undefined ? [normalizeRelativePath(operation.path)] : [],
  ))].sort((left, right) => left.localeCompare(right, "en"));
  if (paths.length === 0) return [];
  const symbolPaths = new Map(index.symbols.map(({ symbolId, path }) => [symbolId, pathKey(path)]));
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const reference of index.references) {
    const source = pathKey(reference.path);
    outgoing.set(source, (outgoing.get(source) ?? 0) + 1);
    for (const target of new Set(reference.resolvedSymbolIds.map((id) => symbolPaths.get(id)))) {
      if (target !== undefined) incoming.set(target, (incoming.get(target) ?? 0) + 1);
    }
  }
  return paths.map((path) => ({
    path,
    inheritanceOrder: indexedConfig(index, path) === undefined ? [] : [...resolveEffective(index, path).inheritanceOrder],
    incomingReferences: incoming.get(pathKey(path)) ?? 0,
    outgoingReferences: outgoing.get(pathKey(path)) ?? 0,
  }));
}

function requireExplicit(context: StagingContext, action: ExplicitChangeAction, operation: string): void {
  if (!context.explicitActions.has(action)) {
    throw new Error(`${operation} 需要计划 metadata.explicitActions 显式包含 ${action}`);
  }
}

function assertManagedPath(input: string): string {
  return normalizeMutableProjectPath(input);
}

function sectionMatches(pattern: string, section: string): boolean {
  const expected = pattern.toLocaleLowerCase("en");
  const actual = section.toLocaleLowerCase("en");
  return expected.endsWith("*") ? actual.startsWith(expected.slice(0, -1)) : actual === expected;
}

function plannedProperties(operations: readonly ChangeOperation[]): readonly { readonly section: string; readonly key: string }[] {
  return operations.flatMap((operation) => {
    if (operation.kind === "setProperty") return [{ section: operation.section, key: operation.key }];
    if (operation.kind === "alignBuildingFootprint") {
      return ["buildingToFootprintOffsetX", "buildingToFootprintOffsetY"].map((key) => ({ section: "core", key }));
    }
    if (operation.kind === "writeTemplate") {
      const document = parseRwmod(encoder.encode(normalizeTemplateContent(operation.content)));
      return document.nodes.flatMap((node) =>
        node.kind === "property" && node.section !== undefined
          ? [{ section: node.section, key: node.key }]
          : [],
      );
    }
    if (operation.kind === "createUnit") {
      return ["name", ...Object.keys(operation.properties)].map((key) => ({ section: "core", key }));
    }
    return [];
  });
}

function candidateProperties(document: RwmodDocument | undefined): Map<string, PropertyNode> {
  const properties = new Map<string, PropertyNode>();
  const sections = new Map<string, number>();
  const keys = new Map<string, number>();
  for (const node of document?.nodes ?? []) {
    if (node.kind === "section") {
      const name = node.name.toLocaleLowerCase("en");
      sections.set(name, (sections.get(name) ?? 0) + 1);
      keys.clear();
    } else if (node.kind === "property" && node.section !== undefined) {
      const section = node.section.toLocaleLowerCase("en");
      const key = node.key.toLocaleLowerCase("en");
      const occurrence = (keys.get(key) ?? 0) + 1;
      keys.set(key, occurrence);
      properties.set(`${section}\0${sections.get(section)}\0${key}\0${occurrence}`, node);
    }
  }
  return properties;
}

function inspectRecipe(index: ProjectIndex, id: string, input?: unknown) {
  const { files, source, entryUnits, mapping } = mapRecipe(readRecipe(id), input);
  const owners = new Map<string, string>();
  for (const symbol of index.symbols) {
    if (symbol.kind !== "unit" || symbol.metadata["loadable"] === false) continue;
    owners.set(unitKey(symbol.name), symbol.path);
    const aliases = symbol.metadata["altNames"];
    if (Array.isArray(aliases)) for (const alias of aliases) {
      if (typeof alias === "string") owners.set(unitKey(alias), symbol.path);
    }
  }
  const originals = new Map(index.configFiles.map(file => [pathKey(file.path), file]));
  const targets = new Map<string, IndexedConfigFile>();
  const unchanged: string[] = [];
  const conflicts: { kind: "path" | "unit"; path: string; existing: string; unit?: string; reason?: "excluded" }[] = [];
  const drafts = [];
  for (const { path, content } of files) {
    const key = pathKey(path);
    const file = originals.get(key);
    const prior = targets.get(key);
    if (prior) {
      conflicts.push({ kind: "path", path, existing: prior.path });
      continue;
    }
    const bytes = encoder.encode(content);
    const contentHash = sha256(bytes);
    targets.set(key, { path, absolutePath: join(index.root, path), contentHash, size: bytes.length, document: parseRwmod(bytes) });
    if (!isConfigCandidatePath(index.config, path)) {
      conflicts.push({ kind: "path", path, existing: path, reason: "excluded" });
    } else if (file && (file.path !== path || file.contentHash !== contentHash)) {
      conflicts.push({ kind: "path", path, existing: file.path });
    } else if (file) {
      unchanged.push(path);
    } else {
      drafts.push({ path, expectedHash: null, content });
    }
  }
  // 单位名和别名都可能继承自模板，按映射后的有效配置检查冲突。
  const configFiles = [...new Map([...originals, ...targets]).values()];
  const inheritance = { config: index.config, configFiles, references: fileInheritance(index.config, configFiles) };
  for (const file of targets.values()) {
    if (!isLoadableEntry(file)) continue;
    const { path } = file;
    const core = resolveEffective(inheritance, path, "core").properties;
    const names = core.flatMap(({ key, value }) => key.toLowerCase() === "name" ? [value] :
      key.toLowerCase() === "altnames" ? value.split(",").map(name => name.trim()).filter(name => !/^NONE$/iu.test(name)) : []);
    for (const unit of names.filter(Boolean)) {
      const existing = owners.get(unitKey(unit));
      if (existing && existing !== path) conflicts.push({ kind: "unit", path, existing, unit });
      else owners.set(unitKey(unit), path);
    }
  }
  const blocked = new Set(conflicts.flatMap(conflict => [conflict.path, conflict.existing]));
  const added = drafts.map(draft => draft.path).filter(path => !blocked.has(path));
  return { preview: { id, source, entryUnits, mapping, added, unchanged, conflicts }, drafts };
}

export function previewRecipe(index: ProjectIndex, id: string, mapping?: unknown) {
  return inspectRecipe(index, id, mapping).preview;
}

/** 配方只补齐缺失文件，已有内容和单位名都不能被替换。 */
export function compileRecipe(index: ProjectIndex, id: string, mapping?: unknown): readonly ChangeOperation[] {
  const { preview, drafts } = inspectRecipe(index, id, mapping);
  const conflict = preview.conflicts[0];
  if (conflict?.reason === "excluded") throw new Error("配方目标不在模组配置扫描范围内：" + conflict.path);
  if (conflict?.kind === "path") throw new Error("配方目标已有不同内容或路径大小写冲突：" + conflict.path);
  if (conflict) throw new Error("配方单位重名：" + conflict.unit + "，已定义于 " + conflict.existing);
  if (!drafts.length) throw new Error("配方已完整存在，无需重复写入：" + id);
  return compileConfigCandidates(index, drafts);
}

/** 将同一基线上的候选草稿合为保留原文的受控操作。 */
export function compileConfigCandidates(index: ProjectIndex, drafts: readonly unknown[]): readonly ChangeOperation[] {
  const groups = new Map<string, { path: string; expectedHash: string | null; contents: Set<string | null> }>();
  for (const input of drafts) {
    const { path: requested, expectedHash, content } = ConfigCandidateSchema.parse(input);
    const path = assertManagedPath(requested);
    const file = indexedConfig(index, path);
    if ((file?.contentHash ?? null) !== expectedHash || (file !== undefined && file.path !== path)) {
      throw new Error(`候选源码基线不匹配：${path}`);
    }
    const group = groups.get(pathKey(path)) ?? { path, expectedHash, contents: new Set() };
    if (group.path !== path) throw new Error(`候选文件路径大小写冲突：${group.path}、${path}`);
    group.contents.add(content);
    groups.set(pathKey(path), group);
  }
  const operations: ChangeOperation[] = [];
  for (const { path, expectedHash, contents } of groups.values()) {
    const file = indexedConfig(index, path);
    const before = file === undefined ? null : sourceDecoder.decode(file.document.source);
    contents.delete(before);
    if (contents.size === 0) continue;
    let content = [...contents][0]!;
    if (contents.size > 1) {
      if (before === null || contents.has(null)) throw new Error(`候选对同一文件有冲突的新增或删除：${path}`);
      const original = candidateProperties(file?.document);
      const changed = new Map<string, string | undefined>();
      const hunks: ReturnType<typeof lineDiff>[number][] = [];
      for (const draft of contents) {
        const text = draft!;
        const properties = candidateProperties(parseRwmod(encoder.encode(text)));
        for (const key of new Set([...original.keys(), ...properties.keys()])) {
          const prev = original.get(key);
          const next = properties.get(key);
          if (prev?.value === next?.value) continue;
          if (changed.has(key) && changed.get(key) !== next?.value) {
            const node = prev ?? next!;
            throw new Error(`候选属性冲突：${path}:${node.line} [${node.section}] ${node.key}`);
          }
          changed.set(key, next?.value);
        }
        for (const hunk of lineDiff(before, text)) {
          const start = hunk.oldStartLine;
          const end = start + hunk.removed.length;
          const overlap = hunks.find((prior) => {
            const priorEnd = prior.oldStartLine + prior.removed.length;
            return start === prior.oldStartLine || (start < priorEnd && prior.oldStartLine < end);
          });
          if (overlap === undefined) hunks.push(hunk);
          else if (overlap.oldStartLine !== start || overlap.removed.length !== hunk.removed.length || overlap.added.join("") !== hunk.added.join("")) {
            throw new Error(`候选内容冲突：${path}:${Math.max(start, overlap.oldStartLine)}`);
          }
        }
      }
      const lines = before.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/gu) ?? [];
      for (const hunk of hunks.sort((a, b) => b.oldStartLine - a.oldStartLine)) {
        lines.splice(hunk.oldStartLine - 1, hunk.removed.length, ...hunk.added);
      }
      content = lines.join("");
    }
    operations.push({ kind: "replaceConfigFile", path, expectedHash, content });
  }
  if (operations.length === 0) throw new Error("候选没有产生配置文件修改");
  return operations;
}

export async function validateChangeOperationsAgainstKnowledge(
  index: ProjectIndex,
  inputOperations: readonly ChangeOperation[],
): Promise<readonly KnowledgeValidationEvidence[]> {
  const operations = inputOperations.flatMap((operation): readonly ChangeOperation[] => {
    if (operation.kind === "createSection") {
      return (operation.properties ?? []).map(({ key, value }) => ({
        kind: "setProperty", path: operation.path, section: operation.section, key, value, occurrence: 1,
      }));
    }
    if (operation.kind === "appendListItem" || operation.kind === "removeListItem") {
      return [{ kind: "setProperty", path: operation.path, section: operation.section, key: operation.key,
        value: operation.value, occurrence: operation.occurrence ?? 1 }];
    }
    if (operation.kind !== "replaceConfigFile") return [operation];
    const before = candidateProperties(indexedConfig(index, operation.path)?.document);
    const after = candidateProperties(operation.content === null ? undefined : parseRwmod(encoder.encode(operation.content)));
    return [...new Set([...before.keys(), ...after.keys()])].flatMap((id): readonly ChangeOperation[] => {
      const old = before.get(id);
      const next = after.get(id);
      if (old?.value === next?.value) return [];
      const node = (next ?? old)!;
      const selector = { path: operation.path, section: node.section!, key: node.key, occurrence: 1 };
      return next === undefined ? [{ kind: "removeProperty", ...selector }] : [{ kind: "setProperty", ...selector, value: next.value }];
    });
  });
  const automaticCooldownKeys = new Set(["autotrigger", "autotriggeronevent", "addactioncooldowntime"]);
  const touchedSections = new Set(
    operations.flatMap((operation) =>
      (operation.kind === "setProperty" || operation.kind === "removeProperty") &&
      automaticCooldownKeys.has(operation.key.toLocaleLowerCase("en"))
        ? [`${pathKey(operation.path)}\0${operation.section.toLocaleLowerCase("en")}`]
        : [],
    ),
  );
  for (const touched of touchedSections) {
    const separator = touched.indexOf("\0");
    const path = touched.slice(0, separator);
    const section = touched.slice(separator + 1);
    if (!section.startsWith("hiddenaction_")) continue;
    const file = index.configFiles.find((candidate) => pathKey(candidate.path) === path);
    const keys = new Set(
      file?.document.nodes.flatMap((node) =>
        node.kind === "property" && node.section?.toLocaleLowerCase("en") === section
          ? [node.key.toLocaleLowerCase("en")]
          : [],
      ) ?? [],
    );
    for (const operation of operations) {
      if (
        (operation.kind !== "setProperty" && operation.kind !== "removeProperty") ||
        pathKey(operation.path) !== path || operation.section.toLocaleLowerCase("en") !== section
      ) continue;
      const key = operation.key.toLocaleLowerCase("en");
      if (operation.kind === "setProperty") keys.add(key);
      else keys.delete(key);
    }
    if (
      keys.has("addactioncooldowntime") &&
      !keys.has("addactioncooldownapplytoactions") &&
      (keys.has("autotrigger") || keys.has("autotriggeronevent"))
    ) {
      throw new Error(
        `[${section}] 的自动触发不能用 addActionCooldownTime 节流；请检查 [core] autoTriggerCooldownTime 或改用独立状态`,
      );
    }
  }
  const properties = [...new Map(
    plannedProperties(operations).map((property) => [
      `${property.section.toLocaleLowerCase("en")}\0${property.key.toLocaleLowerCase("en")}`,
      property,
    ]),
  ).values()];
  if (properties.length === 0) return [];
  const databasePath = await ensureOfficialKnowledgeDatabase({ startDirectory: index.configPath });
  const store = new KnowledgeStore(databasePath);
  const evidence: KnowledgeValidationEvidence[] = [];
  try {
    const exactFacts = store.findFactsByIdentifiers(properties.map((property) => property.key));
    for (const property of properties) {
      const facts = exactFacts.filter((fact) =>
        fact.originalIdentifier.toLocaleLowerCase("en") === property.key.toLocaleLowerCase("en") &&
        fact.appliesTo.some((version) =>
          version.version === index.config.target.primary.version &&
          version.channel === index.config.target.primary.channel) &&
        fact.sectionPatterns.some((pattern) => sectionMatches(pattern, property.section)));
      const forbidden = facts.find((fact) => (fact.status === "confirmed" || fact.status === "reviewed" ||
        (fact.status === "candidate" && fact.conflictIds.length === 0 && fact.sourceIds.includes("rustedwarfare-rwmod"))) &&
        fact.constraints.some((constraint) => constraint.startsWith("禁止写入：")));
      if (forbidden !== undefined) {
        const reason = forbidden.constraints.find((constraint) => constraint.startsWith("禁止写入：")) ?? "禁止写入";
        throw new Error(`知识库拒绝写入 [${property.section}] ${property.key}：${reason.slice("禁止写入：".length)}`);
      }
      evidence.push({
        section: property.section,
        key: property.key,
        specIds: [...new Set(facts.map((fact) => fact.specId))].sort((left, right) => left.localeCompare(right, "en")),
        statuses: [...new Set(facts.map((fact) => fact.status))].sort((left, right) => left.localeCompare(right, "en")),
      });
    }
  } finally {
    store.close();
  }
  return evidence;
}

function configExtensions(config: ProjectConfig): ReadonlySet<string> {
  return new Set(
    [...config.configExtensions, ...config.customExtensions].map((extension) => extension.toLocaleLowerCase("en")),
  );
}

function indexedConfig(index: ProjectIndex, path: string): IndexedConfigFile | undefined {
  const key = pathKey(path);
  return index.configFiles.find((file) => pathKey(file.path) === key);
}

function incomingConfigReferences(index: ProjectIndex, path: string): readonly ProjectReference[] {
  const key = pathKey(path);
  const symbols = new Set(index.symbols.filter((symbol) => pathKey(symbol.path) === key).map((symbol) => symbol.symbolId));
  return index.references.filter((reference) =>
    pathKey(reference.path) !== key &&
    ((reference.kind === "fileInherits" && pathKey(reference.target) === key) ||
      reference.resolvedSymbolIds.some((symbolId) => symbols.has(symbolId))),
  );
}

function inlineTemplateConsumers(index: ProjectIndex, path: string): readonly string[] {
  const key = pathKey(path);
  return [...new Set(index.references.flatMap((reference) =>
    reference.kind === "fileInherits" &&
    reference.propertyKey === "@all-units.template" &&
    pathKey(reference.target) === key
      ? [reference.path]
      : [],
  ))].sort((left, right) => left.localeCompare(right, "en"));
}

function runtimeEffectiveProperties(index: ProjectIndex, path: string): readonly {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}[] {
  return resolveEffective(index, path).properties
    .filter((property) => property.key.toLocaleLowerCase("en") !== "copyfrom" && !property.key.startsWith("@"))
    .map(({ section, key, value }) => ({ section, key, value }));
}

async function setEffectiveProperty(
  context: StagingContext,
  path: string,
  section: string,
  key: string,
  value: string,
): Promise<void> {
  const document = await currentConfigDocument(context, path);
  const count = findProperties(document, { section, key }).length;
  const edit = setPropertyEdit(document, { section, key, occurrence: Math.max(1, count) }, value);
  stageContent(context, path, renderDocument(document, [edit]));
}

async function applyDeleteConfigFile(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "deleteConfigFile" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  const file = indexedConfig(context.index, path);
  if (file === undefined) throw new Error(`项目索引中不存在源码文件：${path}`);
  if (!configExtensions(context.index.config).has(extname(path).toLocaleLowerCase("en"))) {
    throw new Error(`文件扩展名未配置为 RWMod 源码：${path}`);
  }
  if (file.contentHash !== operation.expectedHash) throw new Error(`源码文件原始哈希不匹配：${path}`);
  if (isAllUnitsTemplate(path)) requireExplicit(context, "globalTemplate", "删除目录全局模板");
  const incoming = incomingConfigReferences(context.index, path);
  if (incoming.length > 0) {
    throw new Error(`源码文件仍有 ${incoming.length} 条有效跨文件引用，拒绝删除：${path}`);
  }
  stageContent(context, path, null);
}

async function applyInlineDirectoryTemplate(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "inlineDirectoryTemplate" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  if (!isAllUnitsTemplate(path)) throw new Error("inlineDirectoryTemplate 只接受 all-units.template");
  requireExplicit(context, "globalTemplate", "回融目录全局模板");
  const file = indexedConfig(context.index, path);
  if (file === undefined) throw new Error(`项目索引中不存在目录模板：${path}`);
  if (file.contentHash !== operation.expectedHash) throw new Error(`目录模板原始哈希不匹配：${path}`);
  const incoming = incomingConfigReferences(context.index, path);
  const unsupported = incoming.filter((reference) => reference.propertyKey !== "@all-units.template");
  if (unsupported.length > 0) {
    throw new Error(`目录模板还有 ${unsupported.length} 条显式引用，拒绝回融：${path}`);
  }
  const consumers = inlineTemplateConsumers(context.index, path);
  if (consumers.length === 0) throw new Error(`目录模板没有直接消费者：${path}`);
  const withoutTemplate: ProjectIndex = {
    ...context.index,
    configFiles: context.index.configFiles.filter((candidate) => pathKey(candidate.path) !== pathKey(path)),
    references: context.index.references.filter((reference) =>
      !(reference.kind === "fileInherits" && pathKey(reference.target) === pathKey(path))),
  };
  for (const consumer of consumers) {
    const remaining = new Map(runtimeEffectiveProperties(withoutTemplate, consumer).map((property) => [
      `${property.section.toLocaleLowerCase("en")}\0${property.key.toLocaleLowerCase("en")}`,
      property.value,
    ]));
    for (const property of runtimeEffectiveProperties(context.index, consumer)) {
      const key = `${property.section.toLocaleLowerCase("en")}\0${property.key.toLocaleLowerCase("en")}`;
      if (remaining.get(key) !== property.value) {
        await setEffectiveProperty(context, consumer, property.section, property.key, property.value);
      }
    }
  }
  stageContent(context, path, null);
}

async function currentContent(context: StagingContext, inputPath: string): Promise<Uint8Array> {
  const path = assertManagedPath(inputPath);
  if (context.staged.has(path)) {
    const content = context.staged.get(path);
    if (content === null || content === undefined) throw new Error(`文件已在当前计划中删除：${path}`);
    return content;
  }
  const config = indexedConfig(context.index, path);
  if (config !== undefined) return config.document.source;
  const asset = context.index.assets.find((item) => pathKey(item.path) === pathKey(path));
  if (asset !== undefined) return readFile(asset.absolutePath);
  throw new Error(`项目索引中不存在文件：${path}`);
}

async function currentConfigDocument(context: StagingContext, inputPath: string): Promise<RwmodDocument> {
  const path = assertManagedPath(inputPath);
  if (!configExtensions(context.index.config).has(extname(path).toLocaleLowerCase("en"))) {
    throw new Error(`文件扩展名未配置为 RWMod 源码：${path}`);
  }
  const original = context.staged.has(path) ? undefined : indexedConfig(context.index, path);
  if (original !== undefined) {
    context.metrics.reusedDocuments++;
    return original.document;
  }
  context.metrics.configParses++;
  return parseRwmod(await currentContent(context, path));
}

function stageContent(context: StagingContext, inputPath: string, content: Uint8Array | null): void {
  context.staged.set(assertManagedPath(inputPath), content);
}

async function setProperty(
  context: StagingContext,
  path: string,
  section: string,
  key: string,
  value: string,
  occurrence = 1,
  sectionOccurrence?: number,
): Promise<void> {
  const document = await currentConfigDocument(context, path);
  const edit = setPropertyEdit(document, { section, key, occurrence, ...(sectionOccurrence === undefined ? {} : { sectionOccurrence }) }, value);
  stageContent(context, path, renderDocument(document, [edit]));
}

async function removeProperty(
  context: StagingContext,
  path: string,
  section: string,
  key: string,
  occurrence = 1,
  sectionOccurrence?: number,
): Promise<void> {
  const document = await currentConfigDocument(context, path);
  const edit = removePropertyEdit(document, { section, key, occurrence, ...(sectionOccurrence === undefined ? {} : { sectionOccurrence }) });
  stageContent(context, path, renderDocument(document, [edit]));
}

async function removeEmptySection(context: StagingContext, path: string, section: string): Promise<void> {
  const document = await currentConfigDocument(context, path);
  stageContent(context, path, renderDocument(document, [removeEmptySectionEdit(document, section)]));
}

async function editList(context: StagingContext, operation: ListEdit): Promise<void> {
  const { path, section, key, sectionOccurrence, occurrence } = operation;
  const document = await currentConfigDocument(context, path);
  const sections = document.nodes.filter((node): node is SectionNode => node.kind === "section" && equalName(node.name, section));
  const selector = { section, key, ...(sectionOccurrence === undefined ? {} : { sectionOccurrence }) };
  const properties = findProperties(document, selector);
  const name = sections.length || sectionOccurrence || !operation.overrideInherited
    ? selectOccurrence(sections, "[" + section + "]", sectionOccurrence).name : section;
  const local = !properties.length && !occurrence && operation.overrideInherited ? undefined :
    selectOccurrence(properties, "[" + section + "] " + key, occurrence);
  const hasMacro = local?.rawValue.includes("${") || operation.value.includes("${");
  let index = context.index;
  if (context.staged.size && (!local || hasMacro)) {
    context.metrics.candidateScans++;
    index = await scanProject(index.configPath, { baseline: index, overlay: context.staged });
  }
  const effective = (project: ProjectIndex, file: string, targetSection: string) =>
    resolveEffective(project, file, targetSection).properties
      .find(p => p.section === targetSection && p.key === (local?.key ?? key));
  let source: string;
  if (!local) {
    const property = effective(index, path, name);
    if (!property || (pathKey(property.sourcePath) === pathKey(path) && property.sourceSection === name)) {
      throw new Error("找不到可覆盖的继承列表，请核对来源节或使用 setProperty");
    }
    source = property.rawValue;
  } else {
    source = local.rawValue.trim();
  }
  const target = { ...selector, occurrence: occurrence ?? 1 };
  const previews = new Map<string, { project: ProjectIndex; owner: IndexedConfigFile }>();
  const preview = (raw: string) => {
    const cached = previews.get(raw);
    if (cached) return cached;
    const original = indexedConfig(index, path);
    if (!original) throw new Error("无法定位列表来源：" + path);
    let result = { project: index, owner: original };
    if (!local || raw !== source) {
      const edit = setPropertyEdit(document, target, raw);
      const owner = { ...original, document: parseRwmod(renderDocument(document, [edit])) };
      context.metrics.configParses++;
      result = { owner, project: { ...index, configFiles: index.configFiles.map(f => f === original ? owner : f) } };
    }
    previews.set(raw, result);
    return result;
  };
  const editIn = (file: string, targetSection: string) => editListValue(source, operation, raw => {
    const property = effective(preview(raw).project, file, targetSection);
    if (!property || property.rawValue !== raw || property.value.includes("${")) {
      throw new Error("无法可靠定位或展开列表宏：" + raw);
    }
    return property.value;
  });
  let consumer = path;
  let value: string;
  try {
    value = editIn(path, name);
    if ((hasMacro || source.includes("${")) && (local || source !== value)) {
      // 空列表和新增覆盖没有旧引用，按候选中的实际来源定位消费节。
      const { project: candidate, owner } = preview(value);
      const property = selectOccurrence(findProperties(owner.document, target), key, target.occurrence);
      for (const file of candidate.configFiles) {
        if (!isLoadableEntry(file)) continue;
        for (const p of resolveEffective(candidate, file.path).properties) {
          if (p.sourcePath !== owner.path || p.range.startByte !== property.valueRange.startByte ||
              (file === owner && p.section === name)) continue;
          consumer = file.path;
          editIn(consumer, p.section);
        }
      }
    }
  } catch (error) {
    throw new Error("[" + section + "] " + key + (local ? " 行" + local.line : " 继承值") + " " + consumer + "：" +
      (error instanceof Error ? error.message : String(error)), { cause: error });
  }
  if (source !== value) {
    stageContent(context, path, previews.get(value)?.owner.document.source ??
      renderDocument(document, [setPropertyEdit(document, target, value)]));
  }
}

async function renameSection(context: StagingContext, path: string, section: string, newSection: string, sectionOccurrence?: number): Promise<void> {
  const document = await currentConfigDocument(context, path);
  const sections = document.nodes.filter((node): node is SectionNode => node.kind === "section" && equalName(node.name, section));
  const matches = sectionOccurrence === undefined ? sections : sections.slice(sectionOccurrence - 1, sectionOccurrence);
  if (matches.length === 0) throw new Error(`未找到节：[${section}]`);
  if (document.nodes.some((node) => node.kind === "section" && !matches.includes(node as SectionNode) && equalName(node.name, newSection))) {
    throw new Error(`目标节已存在：[${newSection}]`);
  }
  stageContent(context, path, renderDocument(document, matches.map((node) => ({ range: node.nameRange, newText: newSection }))));
}

async function applyAlignBuildingFootprint(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "alignBuildingFootprint" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  const document = await currentConfigDocument(context, path);
  const effective = resolveEffective(context.index, path, "core");
  const value = (key: string): string | undefined =>
    findProperties(document, { section: "core", key })[0]?.value ??
    effective.properties.find((property) => equalName(property.key, key))?.value;
  const bounds = value("footprint")?.split(",").map((item) => Number(item.trim()));
  if (bounds === undefined || bounds.length !== 4 || !bounds.every(Number.isInteger)) {
    throw new Error(`建筑 ${path} 的有效 footprint 必须是四个整数`);
  }
  if ((bounds[0] ?? 0) > (bounds[2] ?? 0) || (bounds[1] ?? 0) > (bounds[3] ?? 0)) {
    throw new Error(`建筑 ${path} 的 footprint 边界顺序无效`);
  }

  const targets = [
    ["buildingToFootprintOffsetX", ((bounds[0] ?? 0) + (bounds[2] ?? 0) + 1) * 10],
    ["buildingToFootprintOffsetY", ((bounds[1] ?? 0) + (bounds[3] ?? 0) + 1) * 10],
  ] as const;
  let changed = false;
  for (const [key, expected] of targets) {
    const actual = value(key) === undefined ? 10 : Number(value(key));
    if (actual === expected) continue;
    await setProperty(context, path, "core", key, String(expected));
    changed = true;
  }
  if (!changed) throw new Error(`建筑 ${path} 的实体偏移已与 footprint 对齐`);
}

function nodeText(document: RwmodDocument, node: CstNode): string {
  return decoder.decode(document.source.subarray(node.contentRange.startByte, node.contentRange.endByte));
}

async function applyRemoveInvalidLine(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "removeInvalidLine" }>,
): Promise<void> {
  const document = await currentConfigDocument(context, operation.path);
  const issue = document.issues.find(
    (item) => item.code === "RWPARSE003" && item.line === operation.line,
  );
  const node = document.nodes.find((item) => item.kind === "raw" && item.line === operation.line);
  if (issue === undefined || node === undefined) {
    throw new Error(`第 ${operation.line} 行不存在 RWPARSE003，拒绝删除`);
  }
  if (nodeText(document, node) !== operation.expectedText) {
    throw new Error(`第 ${operation.line} 行内容与 expectedText 不一致，拒绝删除`);
  }
  stageContent(context, operation.path, applyTextEdits(document.source, [{ range: node.range, newText: "" }]));
}

async function projectConfigRelativePath(context: StagingContext): Promise<string> {
  return PROJECT_CONFIG_PATH;
}

async function currentProjectConfig(context: StagingContext): Promise<ProjectConfig> {
  const path = await projectConfigRelativePath(context);
  const staged = context.staged.get(path);
  return staged === undefined
    ? context.index.config
    : ProjectConfigSchema.parse(JSON.parse(decoder.decode(staged)));
}

async function stageProjectConfig(context: StagingContext, config: ProjectConfig): Promise<void> {
  context.staged.set(
    await projectConfigRelativePath(context),
    encoder.encode(`${JSON.stringify(ProjectConfigSchema.parse(config), null, 2)}\n`),
  );
}

async function applyAddPackingExclude(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "addPackingExclude" }>,
): Promise<void> {
  const config = await currentProjectConfig(context);
  if (config.packing.exclude.some((pattern) => equalName(pattern, operation.pattern))) {
    throw new Error(`打包排除模式已存在：${operation.pattern}`);
  }
  await stageProjectConfig(context, {
    ...config,
    packing: { ...config.packing, exclude: [...config.packing.exclude, operation.pattern] },
  });
}

async function applyEnableWritePermission(context: StagingContext): Promise<void> {
  const config = await currentProjectConfig(context);
  if (config.permissions.write) throw new Error("项目配置 permissions.write 已为 true");
  await stageProjectConfig(context, {
    ...config,
    permissions: { ...config.permissions, write: true },
  });
}

async function applyInsertComment(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "insertComment" }>,
): Promise<void> {
  const document = await currentConfigDocument(context, operation.path);
  const target = document.nodes.filter((node) => nodeText(document, node) === operation.beforeText)[
    operation.occurrence - 1
  ];
  if (target === undefined) {
    throw new Error(`未找到文本 ${operation.beforeText} 的第 ${operation.occurrence} 次出现`);
  }
  const lineEnding = target.lineEnding === "" ? document.predominantLineEnding : target.lineEnding;
  stageContent(
    context,
    operation.path,
    applyTextEdits(document.source, [
      { range: { startByte: target.range.startByte, endByte: target.range.startByte }, newText: `# ${operation.comment}${lineEnding}` },
    ]),
  );
}

async function applyExtractSections(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "extractSections" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  const targetPath = assertManagedPath(operation.targetPath);
  const ownerPath = assertManagedPath(operation.ownerPath ?? operation.path);
  if (pathKey(path) === pathKey(targetPath)) throw new Error("节提取的源文件与目标文件不能相同");
  const extensions = configExtensions(context.index.config);
  if (!extensions.has(extname(targetPath).toLocaleLowerCase("en"))) {
    throw new Error(`节提取目标扩展名未列入 configExtensions/customExtensions：${targetPath}`);
  }
  const targetAbsolute = await resolveWritableInsideRoot(context.index.root, targetPath);
  if (context.staged.has(targetPath) || (await fileExists(targetAbsolute))) {
    throw new Error(`节提取目标已存在：${targetPath}`);
  }

  const requested = operation.sections.map((section) => section.normalize("NFC").toLocaleLowerCase("en"));
  if (new Set(requested).size !== requested.length) throw new Error("节提取列表不能包含重复名称");
  if (requested.includes("core")) throw new Error("节提取不允许移动 [core]");

  const document = await currentConfigDocument(context, path);
  const sections = document.nodes.filter((node): node is SectionNode => node.kind === "section");
  const ranges = operation.sections.map((name) => {
    const matches = sections.filter((section) => equalName(section.name, name));
    if (matches.length !== 1) throw new Error(`节 [${name}] 应精确匹配一次，实际为 ${matches.length} 次`);
    const section = matches[0];
    if (section === undefined) throw new Error(`未找到节 [${name}]`);
    const index = sections.indexOf(section);
    return {
      section,
      range: {
        startByte: section.range.startByte,
        endByte: sections[index + 1]?.range.startByte ?? document.source.length,
      },
    };
  }).sort((left, right) => left.range.startByte - right.range.startByte);

  const extracted = ranges.map(({ range }) => document.source.subarray(range.startByte, range.endByte));
  const header = operation.headerComment === undefined
    ? new Uint8Array()
    : encoder.encode(`# ${operation.headerComment}${document.predominantLineEnding}`);
  stageContent(context, targetPath, Buffer.concat([header, ...extracted]));
  stageContent(
    context,
    path,
    applyTextEdits(document.source, ranges.map(({ range }) => ({ range, newText: "" }))),
  );

  const owner = await currentConfigDocument(context, ownerPath);
  const properties = findProperties(owner, { section: "core", key: "copyFrom" });
  const relativeTarget = posix.relative(posix.dirname(ownerPath), targetPath);
  const current = properties.at(-1);
  if (current === undefined) {
    await setProperty(context, ownerPath, "core", "copyFrom", relativeTarget);
    return;
  }
  if (current.value.split(",").some((entry) => equalName(entry.trim(), relativeTarget))) {
    throw new Error(`copyFrom 已包含节提取目标：${relativeTarget}`);
  }
  const value = current.value.trim();
  await setProperty(
    context,
    ownerPath,
    "core",
    "copyFrom",
    value.length === 0 ? relativeTarget : `${value}${value.endsWith(",") ? "" : ","}${relativeTarget}`,
    properties.length,
  );
}

function allConfigPaths(context: StagingContext): readonly string[] {
  const extensions = configExtensions(context.index.config);
  const paths = new Set(context.index.configFiles.map((file) => file.path));
  for (const [path, content] of context.staged) {
    if (content !== null && extensions.has(extname(path).toLocaleLowerCase("en"))) paths.add(path);
  }
  return [...paths].sort((left, right) => left.localeCompare(right, "en"));
}

function referenceSelectors(
  index: ProjectIndex,
  predicate: (reference: ProjectReference) => boolean,
): readonly ReferenceSelector[] {
  const groups = new Map<string, { path: string; selector: ReferenceSelector["selector"]; references: ProjectReference[] }>();
  for (const reference of index.references.filter(predicate)) {
    const valueRange = reference.valueRange ?? reference.range;
    if (valueRange === undefined || reference.propertyKey === undefined || reference.indirect) continue;
    const file = indexedConfig(index, reference.path);
    if (file === undefined) continue;
    const property = file.document.nodes.find(
      (node): node is PropertyNode =>
        node.kind === "property" &&
        node.valueRange.startByte === valueRange.startByte &&
        node.valueRange.endByte === valueRange.endByte,
    );
    if (property?.section === undefined) continue;
    const occurrence = file.document.nodes.filter(
      (node): node is PropertyNode =>
        node.kind === "property" &&
        node.section !== undefined &&
        equalName(node.section, property.section ?? "") &&
        equalName(node.key, property.key) &&
        node.range.startByte <= property.range.startByte,
    ).length;
    const selector = { section: property.section, key: property.key, occurrence };
    const groupKey = `${pathKey(reference.path)}\0${property.section.toLocaleLowerCase("en")}\0${property.key.toLocaleLowerCase("en")}\0${occurrence}`;
    const existing = groups.get(groupKey);
    if (existing === undefined) groups.set(groupKey, { path: reference.path, selector, references: [reference] });
    else existing.references.push(reference);
  }
  return [...groups.values()].sort((left, right) => {
    const path = left.path.localeCompare(right.path, "en");
    if (path !== 0) return path;
    const section = left.selector.section.localeCompare(right.selector.section, "en");
    if (section !== 0) return section;
    const key = left.selector.key.localeCompare(right.selector.key, "en");
    return key === 0 ? left.selector.occurrence - right.selector.occurrence : key;
  });
}

async function updateReferenceValues(
  context: StagingContext,
  predicate: (reference: ProjectReference) => boolean,
  update: (value: string, path: string, references: readonly ProjectReference[]) => string,
  tokenReplacement?: { readonly oldName: string; readonly newName: string },
): Promise<number> {
  const selectors = referenceSelectors(context.index, predicate);
  const byPath = new Map<string, ReferenceSelector[]>();
  for (const selector of selectors) {
    byPath.set(selector.path, [...(byPath.get(selector.path) ?? []), selector]);
  }
  let changed = 0;
  for (const path of [...byPath.keys()].sort((left, right) => left.localeCompare(right, "en"))) {
    const document = await currentConfigDocument(context, path);
    const edits: TextEdit[] = [];
    for (const descriptor of byPath.get(path) ?? []) {
      const property = findProperties(document, descriptor.selector)[descriptor.selector.occurrence - 1];
      if (property === undefined) continue;
      if (tokenReplacement !== undefined) {
        const ranges = new Map<number, TextEdit>();
        for (const reference of descriptor.references) {
          const source = reference.valueRange ?? reference.range;
          const token = reference.range;
          if (source === undefined || token === undefined) continue;
          const startByte = property.valueRange.startByte + token.startByte - source.startByte;
          const endByte = property.valueRange.startByte + token.endByte - source.startByte;
          if (startByte < property.valueRange.startByte || endByte > property.valueRange.endByte ||
            !equalName(Buffer.from(document.source.subarray(startByte, endByte)).toString("utf8"), tokenReplacement.oldName)) continue;
          ranges.set(startByte, { range: { startByte, endByte }, newText: tokenReplacement.newName });
        }
        if (ranges.size > 0) {
          edits.push(...ranges.values());
          changed += ranges.size;
          continue;
        }
      }
      const value = update(property.value, path, descriptor.references);
      if (value === property.value) continue;
      edits.push(setPropertyEdit(document, descriptor.selector, value));
      changed += 1;
    }
    if (edits.length > 0) stageContent(context, path, renderDocument(document, edits));
  }
  return changed;
}

function escapedPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceIdentifier(value: string, oldName: string, newName: string): string {
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_.-])${escapedPattern(oldName)}(?![A-Za-z0-9_.-])`,
    "giu",
  );
  return value.replace(pattern, newName);
}

function replaceEntityReference(
  value: string,
  entity: ProjectSymbolKind,
  oldName: string,
  newName: string,
): string {
  let updated = replaceIdentifier(value, oldName, newName);
  for (const [prefix, kind] of CHANGE_ENTITY_PREFIXES) {
    if (kind !== entity) continue;
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_.-])${escapedPattern(prefix + oldName)}(?![A-Za-z0-9_.-])`,
      "giu",
    );
    updated = updated.replace(pattern, (match) => `${match.slice(0, match.length - oldName.length)}${newName}`);
  }
  return updated;
}

function sectionEntity(section: string): { readonly kind: ProjectSymbolKind; readonly name: string; readonly prefix: string } | undefined {
  const lower = section.toLocaleLowerCase("en");
  for (const [prefix, kind] of CHANGE_ENTITY_PREFIXES) {
    if (lower.startsWith(prefix.toLocaleLowerCase("en"))) {
      return { kind, name: section.slice(prefix.length), prefix: section.slice(0, prefix.length) };
    }
  }
  return undefined;
}

async function renameDefinitions(
  context: StagingContext,
  entity: Extract<ChangeOperation, { readonly kind: "renameEntity" }>["entity"],
  oldName: string,
  newName: string,
  definition?: ProjectSymbol,
): Promise<number> {
  let changed = 0;
  for (const path of allConfigPaths(context)) {
    if (definition !== undefined && pathKey(path) !== pathKey(definition.path)) continue;
    const document = await currentConfigDocument(context, path);
    const edits: TextEdit[] = [];
    if (entity === "unit") {
      for (const property of document.nodes) {
        if (
          property.kind === "property" &&
          property.section !== undefined &&
          equalName(property.section, "core") &&
          equalName(property.key, "name") &&
          equalName(property.value, oldName)
        ) {
          edits.push({ range: property.valueRange, newText: newName });
          changed += 1;
        }
      }
    } else if (entity === "memory") {
      for (const property of document.nodes) {
        if (property.kind !== "property" || !equalName(property.key, "defineUnitMemory")) continue;
        const updated = replaceIdentifier(property.value, oldName, newName);
        if (updated !== property.value) {
          edits.push({ range: property.valueRange, newText: updated });
          changed += 1;
        }
      }
    } else {
      const original = indexedConfig(context.index, path)?.document;
      const selectedOccurrence = definition?.range === undefined ? undefined : original?.nodes.filter((node) => node.kind === "section" &&
        node.name === definition.section && node.nameRange.startByte <= definition.range!.startByte).length;
      let occurrence = 0;
      for (const node of document.nodes) {
        if (node.kind !== "section") continue;
        const entityDefinition = sectionEntity(node.name);
        if (entityDefinition?.kind === entity && equalName(entityDefinition.name, oldName)) {
          if (definition !== undefined && node.name !== definition.section) continue;
          occurrence++;
          if (selectedOccurrence !== undefined && occurrence !== selectedOccurrence) continue;
          edits.push({ range: node.nameRange, newText: `${entityDefinition.prefix}${newName}` });
          changed += 1;
        }
      }
    }
    if (edits.length > 0) stageContent(context, path, renderDocument(document, edits));
  }
  return changed;
}

async function applyRenameEntity(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "renameEntity" }>,
): Promise<void> {
  requireExplicit(context, "bulkRename", "实体重命名");
  if (equalName(operation.oldName, operation.newName)) throw new Error("实体新旧名称不能相同");
  const scoped = operation.path !== undefined || operation.symbolId !== undefined;
  const selected = context.index.symbols.filter((symbol) => symbol.kind === operation.entity && equalName(symbol.name, operation.oldName) &&
    (operation.path === undefined || pathKey(symbol.path) === pathKey(operation.path)) &&
    (operation.symbolId === undefined || symbol.symbolId === operation.symbolId));
  if (scoped && selected.length !== 1) throw new Error(`实体重命名选择器命中 ${selected.length} 个定义`);
  const oldSymbols = new Set(selected.map((symbol) => symbol.symbolId));
  if (operation.updateReferences) {
    const matches = (reference: ProjectReference): boolean => reference.targetKind === operation.entity &&
      equalName(reference.target, operation.oldName) && reference.effective !== false &&
      ((!scoped && reference.resolvedSymbolIds.length === 0) || reference.resolvedSymbolIds.some((id) => oldSymbols.has(id)));
    if (scoped) {
      const tokenIdentity = (reference: ProjectReference) => `${reference.path}:${reference.range?.startByte}:${reference.range?.endByte}`;
      const selectedTokens = new Set(context.index.references.filter(matches).map(tokenIdentity));
      const shared = context.index.references.find((reference) => selectedTokens.has(tokenIdentity(reference)) && reference.effective !== false &&
        reference.targetKind === operation.entity && reference.resolvedSymbolIds.some((id) => !oldSymbols.has(id)));
      if (shared !== undefined) throw new Error(`共享引用 ${shared.path} 被多个单位使用；请先将目标单位的调用独立到自身配置`);
    }
    await updateReferenceValues(context, matches,
      (value) => replaceEntityReference(value, operation.entity, operation.oldName, operation.newName),
      { oldName: operation.oldName, newName: operation.newName });
  }
  const definitions = await renameDefinitions(context, operation.entity, operation.oldName, operation.newName,
    scoped ? selected[0] : undefined);
  if (definitions === 0) throw new Error(`未找到要重命名的 ${operation.entity}：${operation.oldName}`);
}

async function applyUpdateReferences(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "updateReferences" }>,
): Promise<void> {
  if (operation.paths.length === 0) requireExplicit(context, "bulkRename", "全项目引用更新");
  const paths = new Set(operation.paths.map(pathKey));
  const changed = await updateReferenceValues(
    context,
    (reference) =>
      (operation.paths.length === 0 || paths.has(pathKey(reference.path))) &&
      (reference.kind === operation.referenceType || reference.targetKind === operation.referenceType) &&
      equalName(reference.target, operation.oldTarget),
    (value) => replaceIdentifier(value, operation.oldTarget, operation.newTarget),
  );
  if (changed === 0) throw new Error(`没有找到匹配的 ${operation.referenceType} 引用：${operation.oldTarget}`);
}

function replacePathReference(value: string, sourcePath: string, from: string, to: string): string {
  const sourceDirectory = posix.dirname(sourcePath);
  const oldRelative = posix.relative(sourceDirectory, from);
  const newRelative = posix.relative(sourceDirectory, to);
  const candidates: readonly [string, string][] = [
    [`ROOT:${from}`, `ROOT:${to}`],
    [`/${from}`, `/${to}`],
    [from, to],
    [oldRelative, newRelative],
    [oldRelative.replaceAll("/", "\\"), newRelative.replaceAll("/", "\\")],
  ];
  const seen = new Set<string>();
  for (const [oldPath, newPath] of [...candidates].sort((left, right) => right[0].length - left[0].length)) {
    if (oldPath.length === 0) continue;
    const key = oldPath.toLocaleLowerCase("en");
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = new RegExp(escapedPattern(oldPath), "giu");
    if (pattern.test(value)) return value.replace(pattern, newPath);
  }
  return value;
}

function relocateConfigReference(value: string, oldSourcePath: string, newSourcePath: string, targetPath: string): string {
  const oldRelative = posix.relative(posix.dirname(oldSourcePath), targetPath);
  const newRelative = posix.relative(posix.dirname(newSourcePath), targetPath);
  const candidates: readonly [string, string][] = [
    [`ROOT:${targetPath}`, `ROOT:${targetPath}`],
    [`/${targetPath}`, `/${targetPath}`],
    [targetPath, targetPath],
    [oldRelative, newRelative],
    [oldRelative.replaceAll("/", "\\"), newRelative.replaceAll("/", "\\")],
  ];
  for (const [oldValue, newValue] of candidates) {
    if (oldValue.length === 0 || oldValue === newValue) continue;
    const pattern = new RegExp(`(?<![A-Za-z0-9_.-])${escapedPattern(oldValue)}(?![A-Za-z0-9_.-])`, "giu");
    if (pattern.test(value)) return value.replace(pattern, newValue);
  }
  return value;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function assertPlanArtifactPath(context: StagingContext, input: string): string {
  const path = normalizeRelativePath(input);
  const parts = path.split("/");
  if (
    parts.length < 5 ||
    parts[0] !== ".rwmod" ||
    parts[1] !== "plans" ||
    parts[2] !== context.planId ||
    parts[3] !== "assets" ||
    parts.slice(4).some((part) => part.length === 0 || part === ".")
  ) {
    throw new Error(`replaceAsset 产物必须位于当前计划的 .rwmod/plans/${context.planId}/assets/ 下`);
  }
  return path;
}

async function readPlanArtifact(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "replaceAsset" }>,
): Promise<Uint8Array> {
  const artifact = assertPlanArtifactPath(context, operation.artifact);
  const absolute = await resolveWritableInsideRoot(context.index.root, artifact);
  let info;
  try {
    info = await lstat(absolute);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new Error(`replaceAsset 产物不存在：${artifact}`);
    throw error;
  }
  if (!info.isFile()) throw new Error(`replaceAsset 产物必须是普通文件：${artifact}`);
  if (info.size !== operation.bytes) {
    throw new Error(`replaceAsset 产物大小不匹配：声明 ${operation.bytes}，实际 ${info.size}`);
  }
  const content = await readFile(absolute);
  if (content.byteLength !== operation.bytes) {
    throw new Error(`replaceAsset 产物大小不匹配：声明 ${operation.bytes}，实际 ${content.byteLength}`);
  }
  const contentHash = sha256(content);
  if (contentHash !== operation.artifactHash) {
    throw new Error(`replaceAsset 产物哈希不匹配：${artifact}`);
  }
  return content;
}

async function currentAssetTarget(
  context: StagingContext,
  inputPath: string,
): Promise<{ readonly path: string; readonly content: Uint8Array | null }> {
  const path = assertManagedPath(inputPath);
  const staged = context.staged.get(path);
  if (staged !== undefined) return { path, content: staged };
  const absolute = await resolveWritableInsideRoot(context.index.root, path);
  try {
    const info = await lstat(absolute);
    if (!info.isFile()) throw new Error(`素材目标必须是普通文件：${path}`);
    return { path, content: await readFile(absolute) };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { path, content: null };
    throw error;
  }
}

async function applyReplaceAsset(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "replaceAsset" }>,
): Promise<void> {
  const target = assertManagedPath(operation.target);
  const targetExtension = extname(target).toLocaleLowerCase("en");
  const isVisualAnimation = target.toLocaleLowerCase("en").endsWith(".rwanim.json");
  const assetExtensions = new Set(
    context.index.config.assetExtensions.map((extension) => extension.toLocaleLowerCase("en")),
  );
  if (!isVisualAnimation && !assetExtensions.has(targetExtension)) {
    throw new Error(`replaceAsset 目标扩展名未列入 assetExtensions 白名单：${target}`);
  }
  const current = await currentAssetTarget(context, target);
  const exists = current.content !== null;
  if (exists && !operation.overwrite) throw new Error(`replaceAsset 目标已存在，必须声明 overwrite=true：${target}`);
  if (current.content !== null) {
    requireExplicit(context, "binaryOverwrite", "素材替换覆盖");
    if (operation.expectedHash === null) throw new Error(`replaceAsset 覆盖必须提供 expectedHash：${target}`);
    const currentHash = sha256(current.content);
    if (currentHash !== operation.expectedHash) {
      throw new Error(`replaceAsset 目标原始哈希不匹配：${target}`);
    }
  } else if (operation.expectedHash !== null) {
    throw new Error(`replaceAsset 新建目标的 expectedHash 必须为 null：${target}`);
  }
  const artifact = await readPlanArtifact(context, operation);
  stageContent(context, target, artifact);
}

async function applyMoveAsset(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "moveAsset" }>,
): Promise<void> {
  const from = assertManagedPath(operation.from);
  const to = assertManagedPath(operation.to);
  if (pathKey(from) === pathKey(to)) throw new Error("素材源路径与目标路径不能相同或仅大小写不同");
  const assetExtensions = new Set(
    context.index.config.assetExtensions.map((extension) => extension.toLocaleLowerCase("en")),
  );
  if (!assetExtensions.has(extname(from).toLocaleLowerCase("en")) || !assetExtensions.has(extname(to).toLocaleLowerCase("en"))) {
    throw new Error("素材移动的源和目标扩展名都必须在 assetExtensions 白名单中");
  }
  const source = context.index.assets.find((asset) => pathKey(asset.path) === pathKey(from));
  if (source === undefined) throw new Error(`项目中不存在素材：${from}`);
  const targetAbsolute = await resolveWritableInsideRoot(context.index.root, to);
  if (await fileExists(targetAbsolute)) requireExplicit(context, "binaryOverwrite", "素材目标覆盖");
  const content = await currentContent(context, from);
  if (operation.updateReferences) {
    await updateReferenceValues(
      context,
      (reference) => reference.kind === "assetUse" && pathKey(reference.target) === pathKey(from),
      (value, sourcePath) => replacePathReference(value, sourcePath, from, to),
    );
  }
  stageContent(context, to, content);
  stageContent(context, from, null);
}

function configReferenceMatches(reference: ProjectReference, path: string): boolean {
  const target = reference.target.trim().replace(/^ROOT:/iu, "").replace(new RegExp("^/+", "u"), "");
  try {
    return pathKey(target) === pathKey(path);
  } catch {
    return false;
  }
}

async function applyMoveConfigFile(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "moveConfigFile" }>,
): Promise<void> {
  const from = assertManagedPath(operation.from);
  const to = assertManagedPath(operation.to);
  if (pathKey(from) === pathKey(to)) throw new Error("源码源路径与目标路径不能相同或仅大小写不同");
  const extensions = configExtensions(context.index.config);
  if (!extensions.has(extname(from).toLocaleLowerCase("en")) || !extensions.has(extname(to).toLocaleLowerCase("en"))) {
    throw new Error("源码搬迁的源和目标扩展名都必须在 configExtensions/customExtensions 白名单中");
  }
  if (from.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH || to.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH) {
    throw new Error("不能用 moveConfigFile 搬迁项目配置文件");
  }
  const source = indexedConfig(context.index, from);
  if (source === undefined) throw new Error(`项目中不存在 RWMod 源码：${from}`);
  if (source.contentHash !== operation.expectedHash) throw new Error(`源码原始哈希不匹配：${from}`);
  const incoming = context.index.references.filter(
    (reference) => reference.kind === "fileInherits" && configReferenceMatches(reference, from),
  );
  if (!operation.updateReferences && incoming.length > 0) {
    throw new Error(`源码仍有 ${incoming.length} 条继承引用，不能关闭引用更新：${from}`);
  }
  const targetAbsolute = await resolveWritableInsideRoot(context.index.root, to);
  if (context.staged.has(to) || await fileExists(targetAbsolute)) throw new Error(`源码搬迁目标已存在：${to}`);
  if (operation.updateReferences && incoming.length > 0) {
    await updateReferenceValues(
      context,
      (reference) => reference.kind === "fileInherits" && configReferenceMatches(reference, from),
      (value, sourcePath) => replacePathReference(value, sourcePath, from, to),
    );
  }
  const outgoing = context.index.references.filter(
    (reference) => reference.kind === "fileInherits" && pathKey(reference.path) === pathKey(from),
  );
  if (!operation.updateReferences && outgoing.length > 0) {
    throw new Error(`移动源文件自身还有 ${outgoing.length} 条相对继承引用，不能关闭引用更新：${from}`);
  }
  if (operation.updateReferences && outgoing.length > 0) {
    await updateReferenceValues(
      context,
      (reference) => reference.kind === "fileInherits" && pathKey(reference.path) === pathKey(from),
      (value, sourcePath, references) => references.reduce(
        (current, reference) => relocateConfigReference(current, sourcePath, to, reference.target),
        value,
      ),
    );
  }
  stageContent(context, to, await currentContent(context, from));
  stageContent(context, from, null);
}

async function applyCreateUnit(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "createUnit" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  if (!configExtensions(context.index.config).has(extname(path).toLocaleLowerCase("en"))) {
    throw new Error(`新单位文件扩展名未列入 configExtensions/customExtensions：${path}`);
  }
  const absolute = await resolveWritableInsideRoot(context.index.root, path);
  if (context.staged.has(path) || (await fileExists(absolute))) throw new Error(`新单位目标已存在：${path}`);
  if (operation.templatePath === undefined) {
    stageContent(context, path, encoder.encode(`[core]\nname:${operation.unitName}\n`));
  } else {
    stageContent(context, path, new Uint8Array(await currentContent(context, operation.templatePath)));
    await setProperty(context, path, "core", "name", operation.unitName);
  }
  for (const key of Object.keys(operation.properties).sort((left, right) => left.localeCompare(right, "en"))) {
    const value = operation.properties[key];
    if (value !== undefined) await setProperty(context, path, "core", key, value);
  }
}

async function applyWriteTemplate(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "writeTemplate" }>,
): Promise<void> {
  const path = assertManagedPath(operation.path);
  if (!path.toLocaleLowerCase("en").endsWith(".template")) {
    throw new Error(`模板路径必须以 .template 结尾：${path}`);
  }
  await resolveWritableInsideRoot(context.index.root, path);
  stageContent(context, path, encoder.encode(normalizeTemplateContent(operation.content)));
}

async function applyRuleToFiles(context: StagingContext, rule: string): Promise<number> {
  const renameMatch = /^rename-key:\[([^\]]+)\]\.([^=]+)=(.+)$/u.exec(rule);
  const replaceValueMatch = /^replace-value:\[([^\]]+)\]\.([^:]+):([^=]+)=(.*)$/u.exec(rule);
  let changed = 0;
  for (const path of allConfigPaths(context)) {
    const document = await currentConfigDocument(context, path);
    const edits: TextEdit[] = [];
    if (renameMatch !== null) {
      const [, section = "", oldKey = "", newKey = ""] = renameMatch;
      for (const node of document.nodes) {
        if (
          node.kind === "property" &&
          node.section !== undefined &&
          equalName(node.section, section) &&
          equalName(node.key, oldKey)
        ) {
          edits.push({ range: node.keyRange, newText: newKey });
          changed += 1;
        }
      }
    } else if (replaceValueMatch !== null) {
      const [, section = "", key = "", oldValue = "", newValue = ""] = replaceValueMatch;
      for (const node of document.nodes) {
        if (
          node.kind === "property" &&
          node.section !== undefined &&
          equalName(node.section, section) &&
          equalName(node.key, key) &&
          node.value === oldValue
        ) {
          edits.push({ range: node.valueRange, newText: newValue });
          changed += 1;
        }
      }
    } else {
      throw new Error(
        `不支持的迁移规则：${rule}。支持 rename-key:[section].old=new 与 replace-value:[section].key:old=new`,
      );
    }
    if (edits.length > 0) stageContent(context, path, renderDocument(document, edits));
  }
  return changed;
}

async function applyMigration(
  context: StagingContext,
  operation: Extract<ChangeOperation, { readonly kind: "migrateVersion" }>,
): Promise<void> {
  requireExplicit(context, "versionMigration", "版本迁移");
  const config = await currentProjectConfig(context);
  if (config.target.primary.version !== operation.fromVersion) {
    throw new Error(
      `项目当前目标版本为 ${config.target.primary.version}，与迁移起点 ${operation.fromVersion} 不一致`,
    );
  }
  for (const rule of operation.rules) {
    if ((await applyRuleToFiles(context, rule)) === 0) throw new Error(`迁移规则没有匹配任何属性：${rule}`);
  }
  const channel = operation.toChannel ?? (operation.toVersion === "1.15" ? "stable" : undefined);
  if (channel === undefined) throw new Error("旧版或 Beta 迁移必须显式提供 toChannel");
  const compatibility = [...config.target.compatibility];
  if (
    operation.fromVersion !== operation.toVersion &&
    !compatibility.some(
      (version) =>
        version.version === config.target.primary.version &&
        version.channel === config.target.primary.channel,
    )
  ) {
    compatibility.push(config.target.primary);
  }
  const updated = ProjectConfigSchema.parse({
    ...config,
    target: { primary: { version: operation.toVersion, channel }, compatibility },
  });
  await stageProjectConfig(context, updated);
}

async function stageOperation(context: StagingContext, operation: ChangeOperation): Promise<void> {
  switch (operation.kind) {
    case "replaceConfigFile": {
      const path = assertManagedPath(operation.path);
      if (!isConfigCandidatePath(context.index.config, path)) {
        throw new Error(`候选路径不在模组配置扫描范围内：${path}`);
      }
      const file = indexedConfig(context.index, path);
      const original = await readOptionalTarget(context.index, path);
      if ((file?.contentHash ?? null) !== operation.expectedHash || (original === null ? null : sha256(original)) !== operation.expectedHash ||
        (file !== undefined && file.path !== path)) throw new Error(`候选源码基线不匹配：${path}`);
      stageContent(context, path, operation.content === null ? null : encoder.encode(operation.content));
      return;
    }
    case "createUnit":
      await applyCreateUnit(context, operation);
      return;
    case "writeTemplate":
      await applyWriteTemplate(context, operation);
      return;
    case "deleteConfigFile":
      await applyDeleteConfigFile(context, operation);
      return;
    case "inlineDirectoryTemplate":
      await applyInlineDirectoryTemplate(context, operation);
      return;
    case "setProperty":
      await setProperty(context, operation.path, operation.section, operation.key, operation.value, operation.occurrence, operation.sectionOccurrence);
      return;
    case "removeProperty":
      await removeProperty(context, operation.path, operation.section, operation.key, operation.occurrence, operation.sectionOccurrence);
      return;
    case "removeEmptySection":
      await removeEmptySection(context, operation.path, operation.section);
      return;
    case "removeSection": {
      const document = await currentConfigDocument(context, operation.path);
      stageContent(context, operation.path, renderDocument(document, removeSectionEdits(document, operation.section, operation.sectionOccurrence, operation.comments)));
      return;
    }
    case "createSection": {
      const document = await currentConfigDocument(context, operation.path);
      const edit = createSectionEdit(document, operation);
      if (edit) stageContent(context, operation.path, renderDocument(document, [edit]));
      return;
    }
    case "appendListItem":
    case "removeListItem":
      await editList(context, operation);
      return;
    case "renameSection":
      await renameSection(context, operation.path, operation.section, operation.newSection, operation.sectionOccurrence);
      return;
    case "alignBuildingFootprint":
      await applyAlignBuildingFootprint(context, operation);
      return;
    case "removeInvalidLine":
      await applyRemoveInvalidLine(context, operation);
      return;
    case "addPackingExclude":
      await applyAddPackingExclude(context, operation);
      return;
    case "enableWritePermission":
      await applyEnableWritePermission(context);
      return;
    case "extractSections":
      await applyExtractSections(context, operation);
      return;
    case "insertComment":
      await applyInsertComment(context, operation);
      return;
    case "renameEntity":
      await applyRenameEntity(context, operation);
      return;
    case "updateReferences":
      await applyUpdateReferences(context, operation);
      return;
    case "moveAsset":
      await applyMoveAsset(context, operation);
      return;
    case "replaceAsset":
      await applyReplaceAsset(context, operation);
      return;
    case "moveConfigFile":
      await applyMoveConfigFile(context, operation);
      return;
    case "migrateVersion":
      await applyMigration(context, operation);
      return;
  }
}

function operationLocation(operation: ChangeOperation) {
  const path = "path" in operation ? operation.path : "from" in operation ? operation.from
    : "target" in operation ? operation.target : operation.kind === "enableWritePermission" || operation.kind === "addPackingExclude" || operation.kind === "migrateVersion" ? PROJECT_CONFIG_PATH : undefined;
  const selector = {
    ...("section" in operation ? { section: operation.section } : {}),
    ...("before" in operation && operation.before !== undefined ? { before: operation.before } : {}),
    ...("key" in operation ? { key: operation.key } : {}),
    ...("occurrence" in operation ? { occurrence: operation.occurrence } : {}),
    ...("sectionOccurrence" in operation && operation.sectionOccurrence !== undefined ? { sectionOccurrence: operation.sectionOccurrence } : {}),
    ...("line" in operation ? { line: operation.line } : {}),
    ...("symbolId" in operation && operation.symbolId !== undefined ? { symbolId: operation.symbolId } : {}),
    ...("oldName" in operation ? { entity: operation.entity, name: operation.oldName } : {}),
    ...("oldTarget" in operation ? { referenceType: operation.referenceType, target: operation.oldTarget, paths: operation.paths } : {}),
  };
  return { operationKind: operation.kind, ...(path === undefined ? {} : { path }), ...(Object.keys(selector).length === 0 ? {} : { selector }) };
}

class StageOperationError extends Error {
  readonly code = "RWMOD_CHANGE_STAGE_FAILED";
  constructor(readonly details: Readonly<Record<string, unknown>>, cause: unknown) {
    const location = details["operationIndex"] === undefined ? String(details["path"] ?? "候选文件") : `第 ${details["operationIndex"]} 项 ${details["operationKind"]}${details["path"] === undefined ? "" : ` ${details["path"]}`}`;
    super(`${location} 暂存失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

async function stageChangePlan(index: ProjectIndex, plan: ChangePlan): Promise<StagingContext> {
  const context: StagingContext = {
    index, staged: new Map(), originalHashes: new Map(), explicitActions: explicitActions(plan), planId: plan.planId,
    metrics: { configParses: 0, reusedDocuments: 0, propertyBatches: 0, baselineReads: 0, candidateScans: 0 },
  };
  const pending = new Map<string, { document: RwmodDocument; edits: TextEdit[]; operationIndexes: number[] }>();
  const flush = (path?: string): void => {
    for (const [candidate, batch] of pending) {
      if (path !== undefined && candidate !== path) continue;
      try {
        if (batch.edits.length > 0) {
          stageContent(context, candidate, renderDocument(batch.document, batch.edits));
          context.metrics.propertyBatches++;
        }
      } catch (error) {
        const operationIndex = batch.operationIndexes.length === 1 ? batch.operationIndexes[0]! : undefined;
        throw new StageOperationError(operationIndex === undefined ? { stage: "staging", path: candidate, operationIndexes: batch.operationIndexes }
          : { stage: "staging", operationIndex, ...operationLocation(plan.operations[operationIndex - 1]!) }, error);
      }
      pending.delete(candidate);
    }
  };
  for (const [offset, operation] of plan.operations.entries()) {
    const operationIndex = offset + 1;
    try {
      if (operation.kind === "setProperty" || operation.kind === "removeProperty") {
        const path = assertManagedPath(operation.path);
        let batch = pending.get(path);
        if (batch === undefined) {
          batch = { document: await currentConfigDocument(context, path), edits: [], operationIndexes: [] };
          pending.set(path, batch);
        }
        const selector = { section: operation.section, key: operation.key, occurrence: operation.occurrence,
          ...(operation.sectionOccurrence === undefined ? {} : { sectionOccurrence: operation.sectionOccurrence }) };
        const occurrences = findProperties(batch.document, selector);
        if (occurrences[operation.occurrence - 1] !== undefined && (operation.kind === "setProperty" || (occurrences.length === 1 && (operation.sectionOccurrence === undefined || findProperties(batch.document, { section: operation.section, key: operation.key }).length === 1)))) {
          const edit = operation.kind === "setProperty" ? setPropertyEdit(batch.document, selector, operation.value) : removePropertyEdit(batch.document, selector);
          if (!batch.edits.some((prior) => prior.range.startByte < edit.range.endByte && edit.range.startByte < prior.range.endByte || prior.range.startByte === edit.range.startByte)) {
            batch.edits.push(edit);
            batch.operationIndexes.push(operationIndex);
            continue;
          }
        }
        flush(path);
      } else if (operation.kind === "createSection" || operation.kind === "renameSection" || operation.kind === "removeEmptySection" || operation.kind === "removeSection" || operation.kind === "insertComment" || operation.kind === "removeInvalidLine") {
        flush(assertManagedPath(operation.path));
      } else flush();
      await stageOperation(context, operation);
    } catch (error) {
      if (error instanceof StageOperationError) throw error;
      throw new StageOperationError({ stage: "staging", operationIndex, ...operationLocation(operation) }, error);
    }
  }
  flush();
  for (const [path, content] of context.staged) {
    context.metrics.baselineReads++;
    const before = await readOptionalTarget(index, path);
    const hash = before === null ? null : sha256(before);
    const expected = indexedConfig(index, path)?.contentHash ?? index.assets.find((asset) => pathKey(asset.path) === pathKey(path))?.contentHash;
    if (expected !== undefined && hash !== expected) throw new StageOperationError({ stage: "baseline", path }, new Error("候选文件已发生外部改写"));
    if (path === PROJECT_CONFIG_PATH && before !== null && canonicalJson(asJsonValue(ProjectConfigSchema.parse(JSON.parse(decoder.decode(before))))) !== canonicalJson(asJsonValue(index.config))) {
      throw new StageOperationError({ stage: "baseline", path }, new Error(`项目配置已发生外部改写：${index.configPath}`));
    }
    if (content === null ? before === null : hash === sha256(content)) context.staged.delete(path);
    else context.originalHashes.set(path, hash);
  }
  if (plan.operations.some(op => op.kind === "enableWritePermission") && ![...context.staged.keys()].some(path => path !== PROJECT_CONFIG_PATH)) {
    throw new Error("enableWritePermission 必须与至少一个实际编辑操作同计划");
  }
  if (!context.staged.size && !plan.operations.every(op => op.kind === "appendListItem" || op.kind === "removeListItem" ||
    (op.kind === "createSection" && op.properties))) throw new Error("变更计划没有产生任何文件修改");
  return context;
}

async function readOptionalTarget(index: ProjectIndex, path: string): Promise<Uint8Array | null> {
  if (path.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH) {
    try { return await readFile(index.configPath); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }
  const absolute = await stagedTarget(index, path);
  try { return await readFile(absolute); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function describeStagedFile(context: StagingContext, path: string): Promise<unknown> {
  const beforeHash = context.originalHashes.get(path) ?? null;
  const after = context.staged.get(path) ?? null;
  const metadata = { path, beforeHash, afterHash: after === null ? null : sha256(after) };
  if (!configExtensions(context.index.config).has(extname(path).toLocaleLowerCase("en")) && path !== PROJECT_CONFIG_PATH) return metadata;
  const before = beforeHash === null ? null : (indexedConfig(context.index, path)?.document.source ?? await readOptionalTarget(context.index, path));
  return { ...metadata, diff: lineDiff(before === null ? "" : Buffer.from(before).toString("utf8"), after === null ? "" : Buffer.from(after).toString("utf8")) };
}

function diagnosticPlanFingerprint(diagnostics: readonly Diagnostic[]): string {
  return sha256(
    canonicalJson(
      diagnostics
        .map((diagnostic) => ({ diagnosticId: diagnostic.diagnosticId, severity: diagnostic.severity }))
        .sort((left, right) => left.diagnosticId.localeCompare(right.diagnosticId, "en")),
    ),
  );
}

function diagnosticLogicalKey(diagnostic: Diagnostic): string {
  return canonicalJson({
    code: diagnostic.code,
    category: diagnostic.category,
    severity: diagnostic.severity,
    path: diagnostic.path ?? null,
    consumerPath: diagnostic.details["consumerPath"] ?? null,
    section: diagnostic.details["section"] ?? null,
    key: diagnostic.details["key"] ?? null,
    message: diagnostic.message,
  });
}

function diagnosticErrorCounts(diagnostics: readonly Diagnostic[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const diagnostic of diagnostics) {
    if (!MONITORED_CATEGORIES.has(diagnostic.category) || diagnostic.severity !== "error") continue;
    const key = diagnosticLogicalKey(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function regressionDiagnostics(
  baseline: readonly Diagnostic[],
  candidate: readonly Diagnostic[],
): readonly Diagnostic[] {
  const remaining = new Map(diagnosticErrorCounts(baseline));
  const regressions: Diagnostic[] = [];
  for (const diagnostic of candidate) {
    if (!MONITORED_CATEGORIES.has(diagnostic.category) || diagnostic.severity !== "error") continue;
    const key = diagnosticLogicalKey(diagnostic);
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else regressions.push({ ...diagnostic, existing: false });
  }
  return regressions;
}

function markExistingDiagnostics(
  baseline: readonly Diagnostic[],
  candidate: readonly Diagnostic[],
): readonly Diagnostic[] {
  const counts = new Map<string, number>();
  for (const diagnostic of baseline) {
    const key = diagnosticLogicalKey(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return candidate.map((diagnostic) => {
    const key = diagnosticLogicalKey(diagnostic);
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1);
    return { ...diagnostic, existing: count > 0 };
  });
}

export function summarizeChangeDiagnostics(before: readonly Diagnostic[], after: readonly Diagnostic[]) {
  const bySeverity = (diagnostics: readonly Diagnostic[]) => {
    const counts = { error: 0, warning: 0, info: 0 };
    for (const diagnostic of diagnostics) counts[diagnostic.severity]++;
    return counts;
  };
  const added = markExistingDiagnostics(before, after).filter((diagnostic) => !diagnostic.existing);
  const resolved = markExistingDiagnostics(after, before).filter((diagnostic) => !diagnostic.existing);
  const diagnosticsBySeverity = bySeverity(after);
  return {
    diagnosticCount: after.length,
    errorCount: diagnosticsBySeverity.error,
    diagnosticsBySeverity,
    engineFatalCount: after.filter((diagnostic) => diagnostic.engineFatal === true).length,
    newDiagnosticCount: added.length,
    resolvedDiagnosticCount: resolved.length,
    newDiagnosticsBySeverity: bySeverity(added),
    resolvedDiagnosticsBySeverity: bySeverity(resolved),
  };
}

async function stagedTarget(index: ProjectIndex, path: string): Promise<string> {
  return path.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH
    ? realpath(index.configPath)
    : resolveWritableInsideRoot(index.root, path);
}

async function commitStaged(index: ProjectIndex, staged: ReadonlyMap<string, Uint8Array | null>, snapshot: HistoryManifest): Promise<void> {
  for (const entry of snapshot.entries) {
    const target = await stagedTarget(index, entry.path);
    const before = await readOptionalTarget(index, entry.path);
    if ((before === null ? null : sha256(before)) !== (entry.contentHash ?? null)) {
      throw new Error(`事务文件在写入前发生外部改写：${entry.path}`);
    }
    const content = staged.get(entry.path);
    if (content === null) { await rm(target, { force: true }); continue; }
    if (content === undefined) throw new Error(`缺少暂存文件：${entry.path}`);
    const temporary = `${target}.rwmod-tmp-${snapshot.transactionId}`;
    await mkdir(dirname(target), { recursive: true });
    try {
      await writeFile(temporary, content);
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }
}

async function rollbackAndVerify(
  configPath: string,
  before: ProjectIndex,
  snapshot: HistoryManifest,
): Promise<ProjectIndex> {
  await restoreHistoryEntries(before.root, snapshot, {
    allowProjectConfig: true,
    projectConfigPath: before.configPath,
    verifyAfter: true,
  });
  const restored = await scanProject(configPath);
  if (restored.projectHash !== before.projectHash) {
    throw new Error(
      `事务 ${snapshot.transactionId} 回滚后项目哈希不一致；历史快照已保留，必须人工检查`,
    );
  }
  await finishHistoryTransaction(before.root, snapshot, "rolledBack", restored.projectHash);
  return restored;
}

function validateInlineEquivalence(before: ProjectIndex, after: ProjectIndex, operations: readonly ChangeOperation[]): void {
  const inline = operations.some((operation) => operation.kind === "inlineDirectoryTemplate");
  const moves = operations.filter((operation): operation is Extract<ChangeOperation, { readonly kind: "moveConfigFile" }> => operation.kind === "moveConfigFile");
  if (!inline && moves.length === 0) return;
  const moved = new Map(moves.map((operation) => [pathKey(operation.from), operation.to]));
  for (const file of before.configFiles.filter((candidate) => extname(candidate.path).toLocaleLowerCase("en") === ".ini")) {
    const expectedPath = moved.get(pathKey(file.path)) ?? file.path;
    if (indexedConfig(after, expectedPath) === undefined) throw new Error(`变更后单位文件消失：${expectedPath}`);
    const expected = canonicalJson(asJsonValue(runtimeEffectiveProperties(before, file.path)));
    const actual = canonicalJson(asJsonValue(runtimeEffectiveProperties(after, expectedPath)));
    if (actual !== expected) throw new Error(`变更改变了单位有效配置：${file.path}`);
  }
}

/** 在当前基线或已应用事务的快照上读取计划差异。 */
export async function inspectChangePlanSnapshots(index: ProjectIndex, plan: ChangePlan) {
  if (plan.projectId !== index.config.projectId || plan.planHash !== computeChangePlanHash(plan)) {
    throw new Error("变更计划项目或哈希不匹配");
  }
  const preflight = plan.metadata["preflight"];
  if (typeof preflight !== "object" || preflight === null || Array.isArray(preflight) || preflight["ok"] !== true) {
    throw new Error("有效覆盖需要已通过预检的计划");
  }
  if (plan.baseProjectHash === index.projectHash) {
    const context = await stageChangePlan(index, plan);
    const after = await scanProject(index.configPath, { baseline: index, overlay: context.staged });
    if (after.projectHash !== preflight["projectHash"]) throw new Error("当前候选的项目哈希与预检不匹配");
    return { before: index, after };
  }
  if (index.projectHash === preflight["projectHash"]) {
    const transaction = await findAppliedChangeTransaction(index.configPath, plan.planHash, index.projectHash);
    if (transaction?.beforeProjectHash === plan.baseProjectHash) {
      const manifest = await readHistoryManifest(index.root, transaction.transactionId);
      const before = await scanProject(index.configPath, { baseline: index, overlay: await readHistoryContents(index.root, manifest) });
      if (before.projectHash !== plan.baseProjectHash) throw new Error("事务备份的项目哈希与计划基线不匹配");
      return { before, after: index };
    }
  }
  throw new Error("当前项目与计划基线及已应用快照均不匹配；请从原项目快照读取有效差异");
}

function propertySource(project: ProjectIndex, file: IndexedConfigFile | undefined, section?: string) {
  if (file === undefined) return new Map<string, EffectiveProperty>();
  const effective = resolveEffective(project, file.path, section);
  return new Map(effective.loadable ? effective.properties.map((property) => [`${property.section}\0${property.key}`, property] as const) : []);
}

export function inspectEffectiveChanges(before: ProjectIndex, after: ProjectIndex, filter: { readonly path?: string; readonly section?: string }) {
  const index = (project: ProjectIndex) => new Map(project.configFiles.filter((file) => filter.path === undefined || pathKey(file.path) === pathKey(filter.path)).map((file) => [pathKey(file.path), file]));
  const oldFiles = index(before);
  const newFiles = index(after);
  const identity = (property: EffectiveProperty | undefined) => property === undefined ? undefined :
    JSON.stringify([property.value, property.rawValue ?? property.value, property.sourcePath, property.sourceSection, property.sourceKey]);
  const overridden = (property: EffectiveProperty | undefined) => JSON.stringify(property?.overridden.map(({ sourcePath, value }) => [sourcePath, value]) ?? []);
  return [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().flatMap((fileKey) => {
    const oldFile = oldFiles.get(fileKey);
    const newFile = newFiles.get(fileKey);
    const path = newFile?.path ?? oldFile!.path;
    const original = propertySource(before, oldFile, filter.section);
    const candidate = propertySource(after, newFile, filter.section);
    return [...new Set([...original.keys(), ...candidate.keys()])].sort().flatMap((key) => {
      const oldProperty = original.get(key);
      const newProperty = candidate.get(key);
      const property = newProperty ?? oldProperty!;
      if (property.key.startsWith("@") || property.key === "copyFrom") return [];
      const changed = identity(oldProperty) !== identity(newProperty);
      if (!changed && overridden(oldProperty) === overridden(newProperty)) return [];
      return [{ path, section: property.section, key: property.key, kind: changed ? oldProperty === undefined ? "added" : newProperty === undefined ? "removed" : "changed" : "shadowed", before: oldProperty ?? null, after: newProperty ?? null }];
    });
  });
}

/** 复核候选覆盖层，由共用仿真输入枚举一次性物化。 */
export async function materializeSimulatorCandidate(index: ProjectIndex, planInput: ChangePlan) {
  const plan = ChangePlanSchema.parse(planInput);
  if (plan.planHash !== computeChangePlanHash(plan) || plan.projectId !== index.config.projectId || plan.baseProjectHash !== index.projectHash) {
    throw new Error("候选计划的哈希、项目或基线与当前项目不符");
  }
  await verifyHooks(index,plan);
  const preview = plan.metadata["preflight"];
  if (preview === null || typeof preview !== "object" || Array.isArray(preview) || preview["ok"] !== true) {
    throw new Error("候选仿真需要已通过预检的计划");
  }
  validateAtomicOperations(plan.operations);
  validateGlobalTemplateIntent(index, plan.operations, templateImpacts(index, plan.operations), explicitActions(plan));
  await validateChangeOperationsAgainstKnowledge(index, plan.operations);
  const context = await stageChangePlan(index, plan);
  const candidate = await scanProject(index.configPath, { baseline: index, overlay: context.staged });
  if (candidate.projectHash !== preview["projectHash"] || regressionDiagnostics(index.diagnostics, candidate.diagnostics).length > 0) {
    throw new Error("候选内容与预检快照不一致");
  }
  validateInlineEquivalence(index, candidate, plan.operations);
  const loaded = await loadProjectConfig(index.configPath);
  return { source: { ...loaded, config: candidate.config, overlay: context.staged }, projectHash: candidate.projectHash };
}

export async function applyChangePlan(
  pathOrDirectory: string,
  planInput: ChangePlan,
  options: ApplyChangeOptions = {},
): Promise<ApplyChangeResult> {
  const plan = ChangePlanSchema.parse(planInput);
  validateAtomicOperations(plan.operations);
  if (computeChangePlanHash(plan) !== plan.planHash) throw new Error("变更计划哈希无效，拒绝执行");
  if (plan.operations.every((operation) => operation.kind === "enableWritePermission")) {
    throw new Error("enableWritePermission 必须与至少一个实际编辑操作同计划");
  }
  // 先定位项目根，再在锁内重新扫描，避免两个同基线计划同时通过校验。
  const lockRoot = (await loadProjectConfig(pathOrDirectory)).root;
  if (options.actor === "agent") await assertVisualAgentActive(lockRoot);
  const lock = await acquireProjectLock(lockRoot, "applyChangePlan");
  try {
    const before = await scanProject(pathOrDirectory);
    if (!before.config.permissions.write && options.authorizedPlanHash !== plan.planHash) {
    throw new Error("项目配置 permissions.write=false；本次应用必须提供当前计划的精确 --authorize-write <planHash>");
    }
    if (before.config.projectId !== plan.projectId) throw new Error("变更计划 projectId 与当前项目不匹配");
    if (before.projectHash !== plan.baseProjectHash) throw new Error("项目内容已变化，变更计划基线哈希失效");
    if (diagnosticPlanFingerprint(before.diagnostics) !== diagnosticPlanFingerprint(plan.baselineDiagnostics)) {
      throw new Error("当前诊断基线与变更计划不一致，请重新生成计划");
    }
    const hooked=await verifyHooks(before,plan);
    const graphBridge = plan.metadata["graphBridge"];
    if (graphBridge !== undefined) {
      if (!Array.isArray(graphBridge)) throw new Error("ChangePlan metadata.graphBridge 必须是数组");
      assertGraphBridgeEvidence(before, graphBridge);
    }
    validateGlobalTemplateIntent(before, plan.operations, templateImpacts(before, plan.operations), explicitActions(plan));
    await validateChangeOperationsAgainstKnowledge(before, plan.operations);

  const context = await stageChangePlan(before, plan);
  const changedPaths = [...context.staged.keys()].sort((left, right) => left.localeCompare(right, "en"));
  const snapshot = await createHistorySnapshot(before.root, changedPaths, {
    projectId: before.config.projectId,
    kind: "change",
    projectHash: before.projectHash,
    planId: plan.planId,
    planHash: plan.planHash,
    staged: context.staged,
    expectedBefore: context.originalHashes,
    intent: plan.intent,
    allowProjectConfig: changedPaths.some((path) => path.toLocaleLowerCase("en") === "rwmod.config.json"),
    projectConfigPath: before.configPath,
  });

  let after: ProjectIndex;
  try {
    if (options.actor === "agent") await assertVisualAgentActive(before.root);
    if (hooked) await verifyHooks(before,plan);
    await commitStaged(before, context.staged, snapshot);
    after = await scanProject(before.configPath, { baseline: before });
    validateInlineEquivalence(before, after, plan.operations);
    const preview = plan.metadata["preflight"];
    if (preview !== null && typeof preview === "object" && !Array.isArray(preview) && preview["projectHash"] !== after.projectHash) {
      throw new Error("应用后的项目哈希与预检不一致");
    }
  } catch (error) {
    const restored = await rollbackAndVerify(before.configPath, before, snapshot);
    return { applied: false, rolledBack: true, transactionId: snapshot.transactionId, changedPaths,
      diagnostics: restored.diagnostics, regressions: [], projectHash: restored.projectHash, failure: error instanceof Error ? error.message : String(error) };

  }
  const regressions = regressionDiagnostics(before.diagnostics, after.diagnostics);
  if (regressions.length > 0) {
    const restored = await rollbackAndVerify(before.configPath, before, snapshot);
    return {
      applied: false,
      rolledBack: true,
      transactionId: snapshot.transactionId,
      changedPaths,
      diagnostics: markExistingDiagnostics(before.diagnostics, after.diagnostics),
      regressions,
      projectHash: restored.projectHash,
    };
  }
    if (hooked) {
      try { await publishHooks(after,plan,snapshot.transactionId); }
      catch (error) {
        const restored=await rollbackAndVerify(before.configPath,before,snapshot);
        return {applied:false,rolledBack:true,transactionId:snapshot.transactionId,changedPaths,
          diagnostics:restored.diagnostics,regressions:[],projectHash:restored.projectHash,failure:String(error)};
      }
    }
    await finishHistoryTransaction(before.root, snapshot, "applied", after.projectHash);
  return {
      applied: true,
      rolledBack: false,
      transactionId: snapshot.transactionId,
      changedPaths,
      diagnostics: markExistingDiagnostics(before.diagnostics, after.diagnostics),
      regressions: [],
      projectHash: after.projectHash,
    };
  } finally {
    await lock.release();
  }
}

export async function recoverHistoryTransaction(pathOrDirectory: string, transactionId: string): Promise<{ transactionId: string; projectHash: string; phase: string }> {
  const loaded = await loadProjectConfig(pathOrDirectory);
  const lock = await acquireProjectLock(loaded.root, "recoverHistoryTransaction", { recoverStale: true });
  try {
    const manifest = await readHistoryManifest(loaded.root, transactionId);
    if (manifest.projectId !== loaded.config.projectId || (manifest.phase !== "prepared" && manifest.phase !== "rolledBack")) {
      throw new Error(`事务 ${transactionId} 不属于当前项目或没有可恢复的中断记录`);
    }
    if (manifest.phase === "rolledBack") {
      const current = await scanProject(loaded.configPath);
      if (current.projectHash !== (manifest.afterProjectHash ?? manifest.projectHash)) throw new Error(`事务恢复后项目另有修改：${current.projectHash}`);
      return { transactionId, projectHash: current.projectHash, phase: manifest.phase };
    }
    await restoreHistoryEntries(loaded.root, manifest, { allowProjectConfig: true, projectConfigPath: loaded.configPath, verifyAfter: true });
    const restored = await scanProject(loaded.configPath);
    if (restored.projectHash !== manifest.projectHash) throw new Error(`恢复后项目哈希不匹配：${restored.projectHash}；期望 ${manifest.projectHash}`);
    await recordHookRestore(restored,manifest.transactionId,new Set(manifest.entries.map(e=>e.path)));
    await finishHistoryTransaction(loaded.root, manifest, "rolledBack", restored.projectHash);
    return { transactionId, projectHash: restored.projectHash, phase: "rolledBack" };
  } finally { await lock.release(); }
}

export async function restoreHistoryTransaction(
  pathOrDirectory: string,
  transactionId: string,
  options: RestoreHistoryOptions = {},
): Promise<RestoreHistoryResult> {
  const lockRoot = (await loadProjectConfig(pathOrDirectory)).root;
  if (options.actor === "agent") await assertVisualAgentActive(lockRoot);
  const lock = await acquireProjectLock(lockRoot, "restoreHistoryTransaction");
  try {
    const before = await scanProject(pathOrDirectory);
    if (!before.config.permissions.write) throw new Error("项目配置 permissions.write=false，拒绝恢复历史");
    const target = await readHistoryManifest(before.root, transactionId);
    if (target.projectId !== before.config.projectId) throw new Error("历史事务不属于当前项目");
    if (target.phase === "prepared") throw new Error(`事务尚未完成，请使用 history recover ${transactionId}`);
    const includesProjectConfig = target.entries.some(
      (entry) => entry.path.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH,
    );
    const restoreOptions = includesProjectConfig
      ? { allowProjectConfig: true, projectConfigPath: before.configPath }
      : {};
    const staged = await readHistoryContents(before.root, target);
    const safety = await createHistorySnapshot(
      before.root,
      target.entries.map((entry) => entry.path),
      {
        projectId: before.config.projectId,
        kind: "restore",
        restoredTransactionId: transactionId,
        staged,
        projectHash: before.projectHash,
        intent: `恢复历史事务 ${transactionId} 前的安全快照`,
        ...restoreOptions,
      },
    );
    try {
      if (options.actor === "agent") await assertVisualAgentActive(before.root);
      await commitStaged(before, staged, safety);
      const after = await scanProject(before.configPath);
      await recordHookRestore(after,safety.transactionId,new Set(staged.keys()),before);
      await finishHistoryTransaction(before.root, safety, "applied", after.projectHash);
      return {
        restoredTransactionId: transactionId,
        safetySnapshotId: safety.transactionId,
        projectHash: after.projectHash,
        diagnostics: markExistingDiagnostics(before.diagnostics, after.diagnostics),
      };
    } catch (error) {
      await rollbackAndVerify(before.configPath, before, safety);
      throw new Error(`历史恢复失败，已使用安全快照 ${safety.transactionId} 回滚`, { cause: error });
    }
  } finally {
    await lock.release();
  }
}
