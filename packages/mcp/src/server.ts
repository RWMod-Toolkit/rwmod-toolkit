import { searchPersonal } from "@rwmod/kb";
import { BatchRequests, BatchTimings } from "./batch.js";
import { McpServer, fromJsonSchema, type CallToolResult, type JSONObject, type JsonSchemaType, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  describeAssetVisual,
  automaticHooks, hookGraph, hookStatus, prepareHookSync, syncHooks,
  ChangeApplyError,
  compileConfigCandidates, compileRecipe, parseRecipeMapping,
  controlVisualServer,
  queryVisualGuiSnapshots,
  runVisualWorker,
  runWithVisualActivity,
  queryProjectActionTiming,
  queryProjectUnitActions,
  queryProject,
  resolveEffective,
  resolveInsideRoot,
  resolveWritableInsideRoot,
  summarizeChangeDiagnostics,
  summarizeProject,
  VisualExtensionError,
  type ProjectReferenceKind,
  type ProjectSymbolKind,
} from "@rwmod/core";
import {
  ChangeOperationSchema,
  ChangePlanSchema,
  sha256,
  GraphBridgeEvidenceSchema,
  type GraphBridgeEvidence,
  type JsonValue,
} from "@rwmod/schema";
import * as z from "zod/v4";
import { RwmodMcpContext } from "./context.js";

export type RwmodMcpRuntime = Pick<
  RwmodMcpContext,
  | "searchKnowledge"
  | "getFact"
  | "getEvidencePage"
  | "listKnowledgeSources"
  | "compareKnowledgeSources"
  | "getProjectIndex"
  | "refreshProjectIndex"
  | "diffProjects"
  | "getCodeGraphStatus"
  | "queryCodeGraph"
  | "readCodeGraph"
  | "produceGraphBridge"
  | "watchProject"
  | "queryExternalReferences"
  | "createChangePlan"
  | "applyChangePlan"
> & Partial<Pick<RwmodMcpContext, "projectBatch">>;

export interface RwmodMcpServerOptions {
  readonly changeProjectIds?: readonly string[];
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

const ReadOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MutatingAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const PaginationInputShape = {
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe("返回条数，默认 10，最多 50"),
  offset: z.number().int().min(0).default(0).describe("从零开始的分页偏移量"),
};

const PaginationOutputShape = {
  total: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextOffset: z.number().int().nonnegative().optional(),
};

const ProjectIdSchema = z
  .string()
  .min(1)
  .max(128)
  .describe("rwmod.mcp.json 白名单中的项目 ID");

const ProjectPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .superRefine((value, context) => {
    const normalized = value.replaceAll("\\", "/");
    if (
      value.includes("\0") ||
      normalized.startsWith("/") ||
      /^[a-zA-Z]:\//u.test(normalized) ||
      normalized.split("/").includes("..")
    ) {
      context.addIssue({
        code: "custom",
        message: "路径必须位于项目根内，且不能是绝对路径或包含 .. 片段",
      });
    }
  })
  .transform((value) => value.replaceAll("\\", "/").normalize("NFC"))
  .describe("相对于白名单项目模组根目录的路径");

const FactStatusSchema = z.enum([
  "candidate",
  "conflicted",
  "reviewed",
  "confirmed",
  "rejected",
  "deprecated",
]);

const SourceKindSchema = z.enum([
  "wiki",
  "codeTableText",
  "codeTableJson",
  "rwiniPlugin",
  "rustAssistantTables",
  "xls",
  "tutorial",
  "thirdPartyReconstruction",
  "codegraphSymbol",
  "localReverse",
]);

const RedistributionSchema = z.enum(["allowed", "metadataOnly", "localOnly"]);

const SymbolKindSchema = z.enum([
  "file",
  "section",
  "unit",
  "turret",
  "projectile",
  "action",
  "effect",
  "leg",
  "arm",
  "attachment",
  "animation",
  "decal",
  "resource",
  "memory",
  "tag",
  "asset",
]);

const ReferenceKindSchema = z.enum([
  "contains",
  "fileInherits",
  "sectionInherits",
  "unitRef",
  "entityRef",
  "memoryRead",
  "memoryWrite",
  "tagUse",
  "resourceUse",
  "assetUse",
]);
const WorkspaceReferenceStatusSchema = z.enum(["resolved", "ambiguous", "unresolved", "engine"]);

const DiagnosticCategorySchema = z.enum([
  "syntax",
  "type",
  "reference",
  "asset",
  "security",
  "compatibility",
  "probe",
]);

const JsonItemsOutputSchema = z
  .object({
    ...PaginationOutputShape,
    items: z.array(z.json()),
  })
  .strict();

const CodeGraphCapabilityOutputSchema = z.object({
  languageId: z.literal("rwmod"),
  baselineCommit: z.string().regex(/^[a-f0-9]{40}$/u),
  patchManifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
  parserVersion: z.string(),
  grammarAbi: z.number().int().positive(),
  codegraphVersion: z.string(),
  extensionVersion: z.string().optional(),
  extensionCommit: z.string().optional(),
  home: z.string(),
  entryPath: z.string(),
  provenance: z.enum(["development", "release"]),
}).strict();

const CodeGraphStatusOutputSchema = z.object({
  available: z.boolean(),
  preferredForRead: z.boolean(),
  reason: z.enum(["not_found", "not_initialized", "reindex_required", "pending_changes", "missing_rwmod_nodes", "index_incomplete", "index_incompatible", "writer_locked", "empty_index", "ready"]),
  indexPath: z.string().optional(),
  writer: z.object({ pid: z.number().int().positive(), role: z.enum(["index", "sync", "direct", "daemon", "fallback"]) }).optional(),
  guidance: z.string().optional(),
  projectRoot: z.string(),
  modRoot: z.string(),
  capability: CodeGraphCapabilityOutputSchema.optional(),
  initialized: z.boolean(),
  ready: z.boolean(),
  synced: z.boolean(),
  languages: z.array(z.string()),
  pendingChanges: z.record(z.string(), z.number()),
  rebuildCommand: z.array(z.string()).optional(),
  indexState: z.string().optional(),
  reindexRecommended: z.boolean().optional(),
}).strict();

const VisualPropertyValueSchema = z.object({ raw: z.string().nullable(), value: z.number().nullable() }).strict();
const VisualStringValueSchema = z.object({ raw: z.string().nullable() }).strict();
const AssetVisualMetadataSchema = z.object({
  format: z.enum(["png", "jpeg", "gif", "webp", "bmp"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frameCount: z.number().int().positive(),
  animated: z.boolean(),
}).strict();
const AssetVisualDisplaySchema = z.object({
  scaleFactor: z.number().nullable(),
  scaleFactorX: z.number().nullable(),
  scaleFactorY: z.number().nullable(),
  widthPx: z.number().nullable(),
  heightPx: z.number().nullable(),
  widthTiles: z.number().nullable(),
  heightTiles: z.number().nullable(),
}).strict();
const AssetVisualReferenceSchema = z.object({
  path: z.string(),
  section: z.string().nullable(),
  symbolKind: z.string(),
  symbolName: z.string(),
  propertyKey: z.string(),
  usage: z.enum(["graphics", "turret", "effect", "decal", "projectile", "other"]),
  container: AssetVisualMetadataSchema.optional(),
  totalFrames: VisualPropertyValueSchema.optional(),
  frameWidth: VisualPropertyValueSchema.optional(),
  frameHeight: VisualPropertyValueSchema.optional(),
  scaleImagesTo: VisualPropertyValueSchema.optional(),
  imageScale: VisualPropertyValueSchema.optional(),
  scaleTurretImagesTo: VisualPropertyValueSchema.optional(),
  turretImageScale: VisualPropertyValueSchema.optional(),
  imageScaleX: VisualPropertyValueSchema.optional(),
  imageScaleY: VisualPropertyValueSchema.optional(),
  drawSize: VisualPropertyValueSchema.optional(),
  coreGlobalScale: VisualPropertyValueSchema.optional(),
  radius: VisualPropertyValueSchema.optional(),
  animation: z.object({
    frameStart: VisualPropertyValueSchema.optional(),
    frameEnd: VisualPropertyValueSchema.optional(),
    frameSpeed: VisualPropertyValueSchema.optional(),
    looping: VisualStringValueSchema.optional(),
    pingPong: VisualStringValueSchema.optional(),
  }).strict().optional(),
  effect: z.object({
    scaleFrom: VisualPropertyValueSchema.optional(),
    scaleTo: VisualPropertyValueSchema.optional(),
    life: VisualPropertyValueSchema.optional(),
    fadeInTime: VisualPropertyValueSchema.optional(),
    fadeOut: VisualStringValueSchema.optional(),
    attachedToUnit: VisualStringValueSchema.optional(),
    liveAfterAttachedDies: VisualStringValueSchema.optional(),
    drawUnderUnits: VisualStringValueSchema.optional(),
    createWhenOverLand: VisualStringValueSchema.optional(),
    createWhenOverLiquid: VisualStringValueSchema.optional(),
  }).strict().optional(),
  tileSizePx: z.number().positive().optional(),
  globalScale: z.number().positive().optional(),
  effectiveGlobalScale: z.number().nullable().optional(),
  frame: z.object({
    count: z.number().int().positive(),
    widthPx: z.number().positive(),
    heightPx: z.number().positive(),
    widthTiles: z.number().positive(),
    heightTiles: z.number().positive(),
  }).strict(),
  display: AssetVisualDisplaySchema,
  displayEnd: AssetVisualDisplaySchema.nullable().optional(),
  runtimeRadiusPx: z.number().nullable().optional(),
  radiusTiles: z.number().nullable().optional(),
  notes: z.array(z.string()).optional(),
}).strict();
const AssetVisualOutputSchema = z.object({
  path: z.string(),
  contentHash: z.string(),
  size: z.number().int().nonnegative(),
  visual: AssetVisualMetadataSchema.nullable(),
  tileSizePx: z.number().positive(),
  globalScale: z.number().positive(),
  referenceCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sharedNotes: z.array(z.string()).optional(),
  references: z.array(AssetVisualReferenceSchema),
  warnings: z.array(z.string()),
}).strict();

const ExplicitChangeActionSchema = z.enum(["bulkRename", "binaryOverwrite", "versionMigration", "globalTemplate"]);

// schema 包使用独立的 Zod 类型入口；在 MCP 的 zod/v4 输入层显式收窄，避免退化为 unknown。
const GraphBridgeEvidenceInputSchema = z
  .array(z.json())
  .max(50)
  .default([])
  .transform((value) => GraphBridgeEvidenceSchema.array().parse(value) as unknown as GraphBridgeEvidence[]);

const ChangePlanOutputSchema = z.object({ plan: z.json() }).strict();

const VisualResultSchema = z
  .object({
    ok: z.boolean(),
    data: z.json().optional(),
    diagnostics: z.array(z.json()).default([]),
    warnings: z.array(z.json()).default([]),
    artifacts: z.array(z.json()).default([]),
  })
  .passthrough();

type VisualInput = Record<string, unknown>;
type VisualImage = { type: "image"; data: string; mimeType: string };
function wantsVisualImage(action: string, input: VisualInput): boolean {
  const options = visualRecord(input["options"]);
  if (action === "pixel-board") return input["includeImage"] !== false && !["list","template","export-parts"].includes(String(input["action"]));
  if (action === "unit") return true;
  if (action === "inspect") return (input["includeImage"] ?? options["includeImage"]) === true;
  return ["frame-compare", "alpha-clean", "pixel-repair"].includes(action);
}
const visualDescriptions: Readonly<Record<string, string>> = {
  references: "source 选 project 或 library。可按 query、kind=unit|image 和 offset、limit 查找。仅返回所属根内相对路径，未配置本地库时给出提醒。",
  inspect: "按来源与相对路径读取素材。alpha=true 统计透明度和隐藏颜色，includeImage=true 以 MCP 图片返回预览。",
  unit: "以 MCP 图片返回项目单位与图层信息。source=library 读取本地参考单位，移动预览可指定 walkTime 和 motion。",
  "pixel-board": "多层逐帧像素画板。无需 INI 时用 assembly:{parts:[{board,role:body|turret|decal,target,x,y,angle,anchor}],angles} 试画，返回 assembly.ini 视觉草稿。action=export-parts 用同一份 assembly 批量生成透明 PNG、ini 与 planInput，省略 role 可单独批量导图。diff=true 查看局部前后与变化标记，preview 的 variants 接受 2 至 6 个 {label,operations,palette?} 同基线试画。template 动作用 template 名保存整板或指定 layer，create 可传 template 克隆，insertTemplate 可插入现有画板。assembly 可传 .rwmod/pixel-boards/ 下的 JSON 相对路径或 {unit,bindings,angles}，bindings 将 INI 的图片引用映射到画板名；试画、绘制时返回联动装配。onion=true 看前后帧，clusters=2..64 聚类，colorGroups 可选返回的 groups 中一个或多个 id，compact=true 精简重复像素明细。sample 传 referenceImages 只读取色，按 offset/limit 查全部颜色、每图占比与首个坐标，无需画板。用 create 或 palette 预设 palette 键值表，referenceImages 数组从项目或图库提取颜色（source=project/library、path、可选 region）。默认 warn 报告色板外与低频对比色坐标，strict 限制新用色，free 自由绘制。用 preview 试画看整图，不写历史。draw 时 savePalette=true 可边画边加色。palette 修改需 expectedRevision，swatches 是持久色板。layer、frame 从 0 开始。view=layer 返回独立层，默认合成。read 局部或单层附合成整图 overview。sheet=true 读取、试画或导出图集，导入时 columns 列数配合 frameCount 总帧数可拆图。operations 支持 addLayer、setLayer、moveLayer、deleteLayer、addFrame、setFrame、moveFrame、deleteFrame、anchor、move、rotate、resize。list 列出画板，create 指定 name 和 width/height 或 PNG path。draw 以 operations 数组绘制，一批一步；draw、undo、redo 必传 expectedRevision。左上角为 (0,0)，颜色为 #RRGGBB[AA] 或 palette 键，stamp 的 rows 里点号擦除、空格跳过。read 可带 region、blockSize、zoom，返回 PNG、非空图块和可回填字符图。export 返回原尺寸 PNG 候选，保留原件。示例指令 {op:'rect',x:2,y:2,width:4,height:6,color:'#53D9EF'}。",
  "import-png": "png 为不带前缀的 Base64 PNG。将图片存为项目内独立原稿，返回相对路径和哈希，不接收宿主绝对路径。",
  "alpha-clean": "仅清除 A=0 像素的隐藏 RGB，保留画布、半透明边缘和原稿。发生变化时 artifacts 返回项目内候选。",
  "pixel-repair": "只处理单帧。由 Agent 评估像素密度，grid.kind=detect 可用 full 或 fast，target 明确指定 width、height。只生成候选，不覆盖原稿。",
  "frame-compare": "path 填项目内原版帧，preview 填同项目的预览帧，返回差异统计与 PNG 差值图。",
};
interface VisualContract {
  readonly inputSchema: JsonSchemaType;
  readonly sessionInputSchema?: JsonSchemaType;
}

function visualRecord(value: unknown): VisualInput {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as VisualInput : {};
}

function visualToolInputSchema(contract: VisualContract | undefined, operation: string, contractHash: unknown): StandardSchemaWithJSON<VisualInput> {
  const schema = contract?.sessionInputSchema ?? contract?.inputSchema;
  const fields = visualRecord(schema?.properties);
  const { project: _project, options: domainOptions, input: domainInput, ...directFields } = fields;
  const pathSchema = z.toJSONSchema(ProjectPathSchema, { io: "input", unrepresentable: "any" });
  const inputPaths = { type: "array", items: pathSchema, minItems: 1, maxItems: 256 };
  const acceptsPath = schema === undefined || Object.hasOwn(directFields, "path");
  const strictOptions = Object.hasOwn(visualDescriptions, operation) || operation === "motion-review";
  // 这里只描述 MCP 的项目与路径包装；必填/互斥关系在解包后仍用原契约校验。
  return fromJsonSchema<VisualInput>(asJsonObject({
    type: "object",
    properties: {
      ...directFields,
      projectId: z.toJSONSchema(ProjectIdSchema),
      ...(operation === "pixel-board" ? { path: pathSchema } : acceptsPath ? { path: pathSchema, input: domainInput === undefined ? inputPaths : { anyOf: [inputPaths, domainInput] } } : {}),
      options: { type: "object", properties: { ...directFields, ...visualRecord(visualRecord(domainOptions)["properties"]) }, additionalProperties: !strictOptions },
    },
    required: ["projectId"], additionalProperties: false,
    ...(schema?.$defs === undefined ? {} : { $defs: schema.$defs }),
    "x-visual-operation": operation,
    ...(typeof contractHash === "string" ? { "x-visual-contract-hash": contractHash } : {}),
  }) as JsonSchemaType);
}

const SeverityCountsSchema = z.object({ error: z.number().int().nonnegative(), warning: z.number().int().nonnegative(), info: z.number().int().nonnegative() }).strict();

const ChangeApplyOutputSchema = z
  .object({
    applied: z.boolean(),
    rolledBack: z.boolean(),
    transactionId: z.string(),
    changedPaths: z.array(z.string()),
    diagnosticCount: z.number().int().nonnegative(),
    errorCount: z.number().int().nonnegative(),
    diagnosticsBySeverity: SeverityCountsSchema,
    engineFatalCount: z.number().int().nonnegative(),
    newDiagnosticCount: z.number().int().nonnegative(),
    resolvedDiagnosticCount: z.number().int().nonnegative(),
    newDiagnosticsBySeverity: SeverityCountsSchema,
    resolvedDiagnosticsBySeverity: SeverityCountsSchema,
    diagnosticsQuery: z.object({ tool: z.literal("get_diagnostics"), projectId: ProjectIdSchema }).strict(),
    regressions: z.array(z.json()),
    projectHash: z.string(),
  })
  .strict();

function asJsonObject(value: unknown): JSONObject {
  return JSON.parse(JSON.stringify(value)) as JSONObject;
}

function summarizeMcpResult(output: JSONObject): string {
  const parts: string[] = [];
  if (typeof output["projectId"] === "string") parts.push(`projectId=${output["projectId"]}`);
  if (typeof output["path"] === "string") parts.push(`path=${output["path"]}`);
  if (typeof output["total"] === "number" && typeof output["count"] === "number") {
    parts.push(`count=${output["count"]}/${output["total"]}`);
    if (output["hasMore"] === true) parts.push("hasMore=true");
  }
  if (typeof output["diagnosticCount"] === "number") {
    const sev = output["diagnosticsBySeverity"];
    if (typeof sev === "object" && sev !== null && !Array.isArray(sev)) {
      const s = sev as Record<string, unknown>;
      parts.push(`diagnostics=${output["diagnosticCount"]}(E:${s["error"] ?? 0}/W:${s["warning"] ?? 0}/I:${s["info"] ?? 0})`);
    } else {
      parts.push(`diagnostics=${output["diagnosticCount"]}`);
    }
  }
  if (typeof output["referenceCount"] === "number") parts.push(`references=${output["referenceCount"]}`);
  if (Array.isArray(output["properties"])) parts.push(`properties=${output["properties"].length}`);
  if (Array.isArray(output["sections"])) parts.push(`sections=${output["sections"].length}`);
  if (Array.isArray(output["actions"])) parts.push(`actions=${output["actions"].length}`);
  if (typeof output["applied"] === "boolean") parts.push(`applied=${output["applied"]}`);
  if (typeof output["found"] === "boolean") parts.push(`found=${output["found"]}`);
  if (typeof output["ok"] === "boolean") parts.push(`ok=${output["ok"]}`);
  return parts.length > 0 ? `ok: ${parts.join(", ")} (详见 structuredContent)` : "ok (详见 structuredContent)";
}

function compactAssetVisualForMcp(description: ReturnType<typeof describeAssetVisual>) {
  const roundDisplay = (v: number) => Math.round(v * 10_000) / 10_000;
  const presentNum = (field: { readonly raw: string | null; readonly value: number | null }) =>
    field.raw !== null || field.value !== null
      ? { raw: field.raw, value: field.value === null ? null : roundDisplay(field.value) }
      : undefined;
  const presentStr = (field: { readonly raw: string | null }) =>
    field.raw !== null ? field : undefined;
  const nonEmpty = (entries: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entries)) {
      if (v !== undefined) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const noteFreq = new Map<string, number>();
  for (const ref of description.references) {
    for (const note of new Set(ref.notes)) noteFreq.set(note, (noteFreq.get(note) ?? 0) + 1);
  }
  const sharedNoteSet = new Set([...noteFreq.entries()].filter(([, c]) => c >= 2).map(([n]) => n));
  const sharedNotes = [...sharedNoteSet];
  return {
    ...description,
    ...(sharedNotes.length > 0 ? { sharedNotes } : {}),
    references: description.references.map((ref) => {
      const animation = nonEmpty({
        frameStart: presentNum(ref.animation.frameStart),
        frameEnd: presentNum(ref.animation.frameEnd),
        frameSpeed: presentNum(ref.animation.frameSpeed),
        looping: presentStr(ref.animation.looping),
        pingPong: presentStr(ref.animation.pingPong),
      });
      const effect = nonEmpty({
        scaleFrom: presentNum(ref.effect.scaleFrom),
        scaleTo: presentNum(ref.effect.scaleTo),
        life: presentNum(ref.effect.life),
        fadeInTime: presentNum(ref.effect.fadeInTime),
        fadeOut: presentStr(ref.effect.fadeOut),
        attachedToUnit: presentStr(ref.effect.attachedToUnit),
        liveAfterAttachedDies: presentStr(ref.effect.liveAfterAttachedDies),
        drawUnderUnits: presentStr(ref.effect.drawUnderUnits),
        createWhenOverLand: presentStr(ref.effect.createWhenOverLand),
        createWhenOverLiquid: presentStr(ref.effect.createWhenOverLiquid),
      });
      const optionalProps = nonEmpty({
        totalFrames: presentNum(ref.totalFrames),
        frameWidth: ref.frameWidth.raw !== null ? presentNum(ref.frameWidth) : undefined,
        frameHeight: ref.frameHeight.raw !== null ? presentNum(ref.frameHeight) : undefined,
        scaleImagesTo: presentNum(ref.scaleImagesTo),
        imageScale: presentNum(ref.imageScale),
        scaleTurretImagesTo: presentNum(ref.scaleTurretImagesTo),
        turretImageScale: presentNum(ref.turretImageScale),
        imageScaleX: presentNum(ref.imageScaleX),
        imageScaleY: presentNum(ref.imageScaleY),
        drawSize: presentNum(ref.drawSize),
        coreGlobalScale: presentNum(ref.coreGlobalScale),
        radius: presentNum(ref.radius),
        animation,
        effect,
      });
      const localNotes = ref.notes.filter((note) => !sharedNoteSet.has(note));
      return {
        path: ref.path,
        section: ref.section,
        symbolKind: ref.symbolKind,
        symbolName: ref.symbolName,
        propertyKey: ref.propertyKey,
        usage: ref.usage,
        ...(optionalProps ?? {}),
        ...(ref.effectiveGlobalScale !== null && ref.effectiveGlobalScale !== description.globalScale
          ? { effectiveGlobalScale: roundDisplay(ref.effectiveGlobalScale) }
          : {}),
        frame: ref.frame,
        display: ref.display,
        ...(ref.displayEnd === null ? {} : { displayEnd: ref.displayEnd }),
        ...(ref.runtimeRadiusPx === null ? {} : { runtimeRadiusPx: ref.runtimeRadiusPx }),
        ...(ref.radiusTiles === null ? {} : { radiusTiles: ref.radiusTiles }),
        ...(localNotes.length === 0 ? {} : { notes: localNotes }),
      };
    }),
  };
}

function success(value: unknown): CallToolResult {
  const output = asJsonObject(value);
  return {
    content: [{ type: "text", text: summarizeMcpResult(output) }],
    structuredContent: output,
  };
}

function failure(error: unknown): CallToolResult {
  const message =
    error instanceof DOMException && error.name === "AbortError"
      ? "操作已取消"
      : error instanceof Error
        ? error.message
        : String(error);
  const code = error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : error instanceof DOMException && error.name === "AbortError"
      ? "RWMOD_OPERATION_ABORTED"
      : "RWMOD_MCP_OPERATION_FAILED";
  const envelope = asJsonObject({
    ok: false,
    data: null,
    diagnostics: [{ severity: "error", code, message, ...(error instanceof Error && "details" in error && error.details !== undefined ? { details: error.details } : {}) }],
    warnings: [],
    artifacts: [],
  });
  return {
    isError: true,
    content: [{ type: "text", text: `请求失败：${message}` }],
    structuredContent: envelope,
  };
}

async function execute(operation: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    return success(await operation());
  } catch (error) {
    return failure(error);
  }
}

export async function createRwmodMcpServer(
  context: RwmodMcpRuntime,
  options: RwmodMcpServerOptions = {},
): Promise<McpServer> {
  const server = new McpServer({ name: "rwmod-mcp-server", version: "0.1.0" });
  const changeProjectIds = new Set(options.changeProjectIds ?? []);
  const visualOwnerId = randomUUID();
  let visualCapabilityResult: unknown;
  let visualCapabilityError: unknown;
  try { visualCapabilityResult = await runVisualWorker("capabilities", {}, {}); }
  catch (error) { visualCapabilityError = error; }
  const visualCapabilities = visualRecord(visualRecord(visualCapabilityResult)["data"]);
  const visualContracts = visualRecord(visualCapabilities["operationContracts"]) as Readonly<Record<string, VisualContract>>;
  const visualValidators = new Map<string, StandardSchemaWithJSON<VisualInput>>();

  const validateVisualInput = async (operation: string, input: VisualInput): Promise<VisualInput> => {
    const contract = visualContracts[operation];
    const session = (operation === "effect-edit" || operation === "animation-edit") && typeof input["action"] === "string";
    const schema = session ? contract?.sessionInputSchema : contract?.inputSchema;
    if (schema === undefined) throw visualCapabilityError ?? new VisualExtensionError("RWMOD_VISUAL_CONTRACT_UNAVAILABLE", `扩展未发布 ${operation} 的共享输入契约，请构建扩展并重新启动 MCP`);
    const key = `${operation}:${session ? "session" : "input"}`;
    let validator = visualValidators.get(key);
    if (validator === undefined) { validator = fromJsonSchema<VisualInput>(schema); visualValidators.set(key, validator); }
    const result = await validator["~standard"].validate(input);
    if (result.issues !== undefined) throw new VisualExtensionError("RWMOD_VISUAL_INPUT_INVALID", result.issues.map((issue) => issue.message).join("；"), { operation });
    return result.value;
  };

  const runVisualAction = async (
    action: string,
    input: VisualInput,
    signal: AbortSignal,
    images: VisualImage[],
  ): Promise<VisualInput> => {
    const projectId = ProjectIdSchema.parse(input["projectId"]);
    const index = await context.getProjectIndex(projectId, { signal, refresh: action === "plan" });
    const { projectId: _projectId, input: rawInput, options: rawOptions, ...direct } = input;
    const options = visualRecord(rawOptions);
    const paths = Array.isArray(rawInput) ? z.array(ProjectPathSchema).min(1).max(256).parse(rawInput) : [];
    if (Object.keys(direct).some(key => Object.hasOwn(options, key))) {
      throw new VisualExtensionError("RWMOD_VISUAL_INPUT_INVALID", "请勿在顶层和 options 中重复指定同一参数");
    }
    const base: VisualInput = { ...options, ...direct, project: index.root, ...(rawOptions === undefined ? {} : { options }), ...(rawInput === undefined || Array.isArray(rawInput) ? {} : { input: rawInput }) };
    if (paths.length && (base["path"] !== undefined || base["image"] !== undefined || base["data"] !== undefined)) {
      throw new VisualExtensionError("RWMOD_VISUAL_INPUT_INVALID", "批量 input 不能与 path 或内联图像混用");
    }
    if (base["source"] === "project" && ["inspect", "unit", "motion-review"].includes(action)) delete base["source"];
    for (const key of ["path", "modelPath", "texturePath", ...(action === "frame-compare" ? ["preview"] : [])]) {
      if (base[key] !== undefined) base[key] = ProjectPathSchema.parse(base[key]);
    }
    if (base["officialAssetsRoot"] !== undefined) {
      base["officialAssetsRoot"] = await resolveInsideRoot(index.root, ProjectPathSchema.parse(base["officialAssetsRoot"]));
    }
    const extractPng = (png: VisualInput) => {
      const { data, ...metadata } = png;
      if (png["mime"] !== "image/png" || typeof data !== "string") throw new VisualExtensionError("RWMOD_VISUAL_PNG_INVALID", "视觉预览未能编码为 PNG");
      images.push({ type: "image", data, mimeType: "image/png" });
      return metadata;
    };
    const run = async (candidate: VisualInput): Promise<VisualInput> => {
      if (action === "effect-edit" && candidate["action"] === undefined && typeof candidate["path"] === "string") {
        candidate["action"] = candidate["source"] !== undefined || candidate["edit"] !== undefined || (Array.isArray(candidate["edits"]) && candidate["edits"].length > 0) ? "preview" : "read";
      }
      if (action === "animation-edit" && candidate["action"] === undefined && typeof candidate["path"] === "string") candidate["action"] = candidate["document"] !== undefined || candidate["source"] !== undefined ? "preview" : "read";
      const payload = await validateVisualInput(action, candidate);
      if (action === "capabilities") return visualRecord(visualCapabilityResult);
      if (action === "assets") return runWithVisualActivity(index.root, { operation: "assets", kind: "scan" }, async () => ({ ok: true, data: index.assets.map(({ path, contentHash, size, visual }) => ({ path, contentHash, size, visual: visual ?? null })), diagnostics: [], warnings: [], artifacts: [] }), { editIntent: false });
      if (action==="plan" && !changeProjectIds.has(projectId) &&
          (await automaticHooks(index, "plan")).some(pkg => pkg.trustedExternal)) {
        throw new Error("只读 MCP 不能通过视觉草稿执行本机钩子程序");
      }
      if (action === "plan") return runWithVisualActivity(index.root, { operation: "plan" }, async () => ({
        ok: true, data: { plan: await context.createChangePlan(projectId, {
          intent: typeof payload["intent"] === "string" ? payload["intent"] : "视觉素材变更",
          operations: ChangeOperationSchema.array().parse(payload["operations"]),
          ...(typeof payload["planId"] === "string" ? { planId: payload["planId"] } : {}),
          ...(payload["metadata"] === undefined ? {} : { metadata: visualRecord(payload["metadata"]) as Record<string, JsonValue> }),
        }, signal, index) }, diagnostics: [], warnings: [], artifacts: [],
      }));
      if (action === "serve") {
        const control = payload["action"] === "start" || payload["action"] === "stop" ? payload["action"] : "status";
        const data = control === "status" ? await controlVisualServer(control, index.root, visualOwnerId, { signal }) : await runWithVisualActivity(index.root, { operation: `visual-server-${control}` }, () => controlVisualServer(control, index.root, visualOwnerId, { signal }), { editIntent: false });
        return { ok: true, data, diagnostics: [], warnings: [], artifacts: [] };
      }
      if (action === "screenshot") {
        const mode = payload["action"] === "inbox" || payload["mode"] === "inbox" ? "inbox" : "capture";
        const limit = typeof payload["limit"] === "number" ? payload["limit"] : 8;
        const snapshots = (await queryVisualGuiSnapshots(index.root, mode)).slice(-limit).map(snapshot => extractPng({ ...snapshot }));
        return { ok: true, data: { action: mode, snapshots }, diagnostics: [], warnings: [], artifacts: [] };
      }
      // 候选按哈希读取 PNG，避免同时传输整张 RGBA。
      if (action === "alpha-clean" || action === "pixel-repair") payload["includeImage"] = false;
      if (action === "pixel-board") payload["imageFormat"] = "png";
      const envelope = visualRecord(await runVisualWorker(action, payload, { projectRoot: index.root, signal }));
      if (typeof envelope["ok"] !== "boolean") throw new VisualExtensionError("RWMOD_VISUAL_PROTOCOL", "视觉扩展未返回有效回执");
      if (!envelope["ok"]) return envelope;
      const data = visualRecord(envelope["data"]);
      if (["effect-preview", "effect-trace", "effect-scenario", "effects"].includes(action)) {
        const { fieldSpecs: _omitSpecs, diagnostics: _dupDiag, ...rest } = data;
        return { ...envelope, data: rest };
      }
      if (!wantsVisualImage(action, payload) && action !== "motion-review") return envelope;
      if (action === "unit") {
        if (Array.isArray(data["effectiveSources"])) data["effectiveSourceCount"] = data["effectiveSources"].length;
        delete data["effectiveSources"];
        delete data["diagnostics"];
      }
      const image = visualRecord(data["image"]);
      if (data["status"] === "candidate") {
        const candidate = Array.isArray(envelope["artifacts"]) ? visualRecord(envelope["artifacts"][0]) : {};
        const path = ProjectPathSchema.parse(candidate["path"]);
        const bytes = await readFile(await resolveInsideRoot(index.root, path), { signal });
        if (candidate["mime"] !== "image/png" || bytes.byteLength !== candidate["bytes"] || sha256(bytes) !== candidate["sha256"]) {
          throw new VisualExtensionError("RWMOD_VISUAL_CANDIDATE_INVALID", "候选文件与视觉扩展回执不一致");
        }
        data["image"] = extractPng({ ...image, mime: "image/png", bytes: bytes.byteLength, data: bytes.toString("base64") });
      } else if (typeof image["data"] === "string") {
        if (image["mime"] === "image/png") data["image"] = extractPng(image);
        else {
          const encoded = await runVisualWorker("encode-png", { image }, { projectRoot: index.root, signal });
          data["image"] = extractPng({ ...image, ...visualRecord(visualRecord(encoded)["data"]) });
        }
      }
      if (action === "pixel-board") {
        for (const key of ["overview","onionImage","diffImage","assemblyImage","paletteImage"]) {
          const image = visualRecord(data[key]);
          if (typeof image["data"] !== "string") continue;
          if (image["mime"] === "image/png") data[key] = extractPng(image);
          else {
            const encoded = await runVisualWorker("encode-png", {image}, {projectRoot:index.root,signal});
            data[key] = extractPng(visualRecord(visualRecord(encoded)["data"]));
          }
        }
      }
      return envelope;
    };
    if (!paths.length) return run(base);
    const results: VisualInput[] = [];
    for (const path of paths) {
      signal.throwIfAborted();
      try {
        results.push(await run({ ...base, path }));
      } catch (error) {
        signal.throwIfAborted();
        results.push({ ...visualRecord(failure(error).structuredContent), path });
      }
    }
    const failed = results.filter(item => item["ok"] !== true).length;
    const diagnostics = failed ? [{ severity: "error", code: "RWMOD_VISUAL_BATCH_FAILED", message: `${failed} / ${paths.length} 个视觉输入失败` }] : [];
    return { ok: !failed, data: results, diagnostics, warnings: [], artifacts: [] };
  };

  server.registerTool(
    "search_knowledge",
    {
      title: "搜索 RWMod 规范知识",
      description:
        "在规范 SQLite FTS 中搜索属性、语法、内置参数和行为。结果保留候选/冲突状态；只有 confirmed 事实可自动驱动修改。XLS 条目可作为知识结果返回，但不是 RWMod 源码。",
      inputSchema: z
        .object({
          query: z.string().trim().min(1).max(512).describe("关键词，可使用原始键名、中英文别名或描述"),
          status: FactStatusSchema.optional().describe("可选的证据状态过滤"),
          personal: z.boolean().optional().describe("仅查用户安装的本地笔记，不参与规范审核"),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ query, status, limit, offset, personal }, request) =>
      execute(() => {
        request.mcpReq.signal.throwIfAborted();
        if (personal && status) throw new Error("个人笔记没有规范审核状态");
        if (personal) return searchPersonal(query, limit, offset);
        return context.searchKnowledge(query, {
          limit,
          offset,
          ...(status === undefined ? {} : { status }),
        });
      }),
  );

  server.registerTool(
    "get_fact",
    {
      title: "读取规范事实",
      description: "按稳定 specId 读取完整规范事实，包括原始标识、别名、版本、类型、约束、语义、关系和证据状态。",
      inputSchema: z.object({ specId: z.string().trim().min(1).max(512) }).strict(),
      outputSchema: z.object({ found: z.boolean(), fact: z.json().nullable() }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ specId }, request) =>
      execute(() => {
        request.mcpReq.signal.throwIfAborted();
        const fact = context.getFact(specId);
        return { found: fact !== undefined, fact: fact ?? null };
      }),
  );

  server.registerTool(
    "get_evidence",
    {
      title: "读取事实证据",
      description: "按 evidenceId 或 factId 读取证据片段、定位、构建哈希、版本与支持方向。两个选择器必须且只能提供一个。",
      inputSchema: z
        .object({
          evidenceId: z.string().trim().min(1).max(256).optional(),
          factId: z.string().trim().min(1).max(512).optional(),
          ...PaginationInputShape,
        })
        .strict()
        .refine((input) => Number(input.evidenceId !== undefined) + Number(input.factId !== undefined) === 1, {
          message: "必须且只能提供 evidenceId 或 factId 之一",
        }),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ evidenceId, factId, limit, offset }, request) =>
      execute(() => {
        request.mcpReq.signal.throwIfAborted();
        return context.getEvidencePage(
          {
            ...(evidenceId === undefined ? {} : { evidenceId }),
            ...(factId === undefined ? {} : { factId }),
          },
          { limit, offset },
        );
      }),
  );

  server.registerTool(
    "list_knowledge_sources",
    {
      title: "列出 RWMod 知识来源",
      description: "分页列出已整合来源及其种类、内容哈希、许可证、再分发边界、目标版本和信任级别。",
      inputSchema: z
        .object({
          kind: SourceKindSchema.optional().describe("可选的来源种类过滤"),
          redistribution: RedistributionSchema.optional().describe("可选的再分发边界过滤"),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ kind, redistribution, limit, offset }, request) =>
      execute(() => {
        request.mcpReq.signal.throwIfAborted();
        return context.listKnowledgeSources({
          limit,
          offset,
          ...(kind === undefined ? {} : { kind }),
          ...(redistribution === undefined ? {} : { redistribution }),
        });
      }),
  );

  server.registerTool(
    "compare_knowledge_sources",
    {
      title: "比对 RWMod 知识来源",
      description: "按同一 specId 分组返回各来源的证据陈述，并附上合并事实和全部已记录冲突；不会自动按多数来源裁决。",
      inputSchema: z
        .object({
          specId: z.string().trim().min(1).max(512),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: z
        .object({
          found: z.boolean(),
          specId: z.string(),
          fact: z.json().nullable(),
          ...PaginationOutputShape,
          items: z.array(z.json()),
          conflicts: z.array(z.json()),
        })
        .strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ specId, limit, offset }, request) =>
      execute(() => {
        request.mcpReq.signal.throwIfAborted();
        return context.compareKnowledgeSources(specId, { limit, offset });
      }),
  );

  server.registerTool(
    "codegraph_status",
    {
      title: "检查 RWMod CodeGraph 能力",
      description: "自动发现内置、同工作区或 RWMOD_CODEGRAPH_HOME 指定的 codegraph-rwmod，返回语言 ID、补丁基线、清单哈希、解析器版本和索引状态。",
      inputSchema: z.object({ projectId: ProjectIdSchema, refresh: z.boolean().default(false) }).strict(),
      outputSchema: CodeGraphStatusOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, refresh }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.getCodeGraphStatus(projectId, { refresh });
    }),
  );

  if (context.projectBatch) {
    const batch = context.projectBatch.bind(context);
    server.registerTool(
      "project_batch",
      {
        title: "批量读取项目、代码图、知识与配方",
        description: "按输入顺序执行 1..32 项只读查询。query/read 共用图同步，summary/effective/references 复用项目快照，knowledge/recipes 返回精简条目，recipe 预览移植冲突。可用 timings 查看分段计时。静态分页从 0 开始，原文行号从 1 开始。",
        inputSchema: z.object({ projectId: ProjectIdSchema, requests: BatchRequests, timings: z.boolean().optional() }).strict(),
        outputSchema: z.object({ projectHash: z.string().optional(), status: CodeGraphStatusOutputSchema.optional(), results: z.array(z.json()), timings: BatchTimings.optional() }).strict(),
        annotations: ReadOnlyAnnotations,
      },
      async ({ projectId, requests, timings }, request) => execute(() => batch(projectId, requests, request.mcpReq.signal, timings)),
    );
  }

  server.registerTool(
    "codegraph_query",
    {
      title: "优先查询 RWMod 工程图",
      description: "使用补丁版 RWMod 语法查询单位、行动、效果、抛射体等图节点；自动同步待处理变更，能力或 rwmod 节点缺失时直接失败。",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        query: z.string().trim().min(1).max(512),
        kind: SymbolKindSchema.optional(),
        limit: z.number().int().min(1).max(50).default(10),
      }).strict(),
      outputSchema: z.object({
        capability: CodeGraphCapabilityOutputSchema,
        status: CodeGraphStatusOutputSchema,
        result: z.json(),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, query, kind, limit }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.queryCodeGraph(projectId, query, { limit, ...(kind === undefined ? {} : { kind }) });
    }),
  );

  server.registerTool(
    "codegraph_bridge",
    {
      title: "生成 GraphBridge 变更证据",
      description: "查询补丁版 RWMod CodeGraph，并把图节点绑定到当前 ProjectIndex 快照、符号范围和知识 specId；结果可直接放入 ChangePlan metadata.graphBridge，过期或越界证据会被拒绝。",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        query: z.string().trim().min(1).max(512),
        kind: SymbolKindSchema.optional(),
        limit: z.number().int().min(1).max(50).default(10),
        specId: z.string().trim().min(1).max(512).optional(),
        originalKey: z.string().trim().min(1).max(512).optional(),
      }).strict(),
      outputSchema: z.object({
        projectId: z.string(),
        projectHash: z.string(),
        status: CodeGraphStatusOutputSchema,
        evidence: z.array(z.json()),
        skipped: z.array(z.json()),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, query, kind, limit, specId, originalKey }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.produceGraphBridge(projectId, query, {
        limit,
        ...(kind === undefined ? {} : { kind }),
        ...(specId === undefined ? {} : { specId }),
        ...(originalKey === undefined ? {} : { originalKey }),
      });
    }),
  );

  server.registerTool(
    "codegraph_read",
    {
      title: "读取 RWMod 图节点或文件",
      description: "使用 CodeGraph 返回符号源码与关系轨迹，或按 modRoot 相对路径读取文件片段；不会退回普通文本读取冒充图结果。",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        name: z.string().trim().min(1).max(512).optional(),
        file: ProjectPathSchema.optional(),
        offset: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(2_000).default(200),
      }).strict().refine((input) => input.name !== undefined || input.file !== undefined, {
        message: "必须提供 name 或 file",
      }),
      outputSchema: z.object({
        capability: CodeGraphCapabilityOutputSchema,
        status: CodeGraphStatusOutputSchema,
        text: z.string(),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, name, file, offset, limit }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.readCodeGraph(projectId, {
        ...(name === undefined ? {} : { name }),
        ...(file === undefined ? {} : { file }),
        offset,
        limit,
      });
    }),
  );

  server.registerTool(
    "project_summary",
    {
      title: "读取模组项目摘要",
      description: "扫描或复用白名单项目索引，返回项目哈希、目标版本、静态统计和自动发现的 codegraph-rwmod 状态；不会运行 probe。",
      inputSchema: z.object({ projectId: ProjectIdSchema }).strict(),
      outputSchema: z
        .object({
          projectId: z.string(),
          projectType: z.string(),
          target: z.json(),
          projectHash: z.string(),
          configFileCount: z.number().int().nonnegative(),
          assetCount: z.number().int().nonnegative(),
          symbolCount: z.number().int().nonnegative(),
          referenceCount: z.number().int().nonnegative(),
          diagnosticCount: z.number().int().nonnegative(),
          engineFatalCount: z.number().int().nonnegative(),
          symbolsByKind: z.record(z.string(), z.number().int().nonnegative()),
          referencesByKind: z.record(z.string(), z.number().int().nonnegative()),
          diagnosticsBySeverity: z.record(z.string(), z.number().int().nonnegative()),
          codeGraph: CodeGraphStatusOutputSchema,
        })
        .strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId }, request) =>
      execute(async () => {
        const [index, codeGraph] = await Promise.all([
          context.getProjectIndex(projectId, { signal: request.mcpReq.signal }),
          context.getCodeGraphStatus(projectId),
        ]);
        return { ...summarizeProject(index), codeGraph };
      }),
  );

  server.registerTool(
    "project_diff",
    {
      title: "比较两个 RWMod ProjectIndex",
      description: "刷新并比较两个白名单项目的文件、素材、符号、引用、诊断和继承后有效属性；只读，不修改项目。",
      inputSchema: z.object({
        beforeProjectId: ProjectIdSchema,
        afterProjectId: ProjectIdSchema,
      }).strict(),
      outputSchema: z.object({
        projectId: z.string(),
        beforeProjectHash: z.string(),
        afterProjectHash: z.string(),
        files: z.array(z.json()),
        assets: z.array(z.json()),
        symbols: z.array(z.json()),
        references: z.array(z.json()),
        diagnostics: z.array(z.json()),
        effective: z.array(z.json()),
        changed: z.boolean(),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ beforeProjectId, afterProjectId }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.diffProjects(beforeProjectId, afterProjectId, request.mcpReq.signal);
    }),
  );

  server.registerTool(
    "inspect_symbol",
    {
      title: "检查 RWMod 符号",
      description: "按符号 ID、根内相对路径、名称或种类检查项目符号，返回节点元数据以及入边/出边数量。至少提供一个选择器。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          symbolId: z.string().trim().min(1).max(512).optional(),
          path: ProjectPathSchema.optional(),
          name: z.string().trim().min(1).max(512).optional(),
          kind: SymbolKindSchema.optional(),
          ...PaginationInputShape,
        })
        .strict()
        .refine(
          (input) =>
            input.symbolId !== undefined || input.path !== undefined || input.name !== undefined || input.kind !== undefined,
          { message: "至少提供 symbolId、path、name 或 kind 之一" },
        ),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, symbolId, path, name, kind, limit, offset }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        return queryProject(index, {
          kind: "symbols",
          ...(symbolId === undefined ? {} : { symbolId }),
          ...(path === undefined ? {} : { path }),
          ...(name === undefined ? {} : { name }),
          ...(kind === undefined ? {} : { symbolKind: kind }),
          limit,
          offset,
        });
      }),
  );

  server.registerTool(
    "find_references",
    {
      title: "查找 RWMod 引用",
      description: "查询符号入边/出边，或按来源路径、原始目标和引用种类过滤；返回属性键、源码字节范围、解析结果与外部标记。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          symbolId: z.string().trim().min(1).max(512).optional(),
          direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
          path: ProjectPathSchema.optional(),
          target: z.string().trim().min(1).max(512).optional(),
          kind: ReferenceKindSchema.optional(),
          includeExternal: z.boolean().default(false),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, symbolId, direction, path, target, kind, includeExternal, limit, offset }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        return queryProject(index, {
          kind: "references",
          ...(symbolId === undefined ? {} : { symbolId }),
          direction,
          ...(path === undefined ? {} : { path }),
          ...(target === undefined ? {} : { target }),
          ...(kind === undefined ? {} : { referenceKind: kind }),
          includeExternal,
          limit,
          offset,
        });
      }),
  );

  server.registerTool(
    "find_external_references",
    {
      title: "解析工作区外部引用",
      description: "在 MCP 白名单项目之间只读解析 CORE/SHARED 外部引用；唯一匹配才标记 resolved，多候选或缺失保持明确状态，不会跨项目写入。",
      inputSchema: z.object({
        sourceProjectId: ProjectIdSchema.optional(),
        projectIds: z.array(ProjectIdSchema).max(64).optional(),
        target: z.string().trim().min(1).max(512).optional(),
        kind: ReferenceKindSchema.optional(),
        status: WorkspaceReferenceStatusSchema.optional(),
        limit: z.number().int().min(1).max(1_000).default(50),
        offset: z.number().int().min(0).default(0),
      }).strict(),
      outputSchema: z.object({
        projectIds: z.array(z.string()),
        sourceProjectId: z.string().nullable(),
        total: z.number().int().nonnegative(),
        count: z.number().int().nonnegative(),
        offset: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        nextOffset: z.number().int().nonnegative().optional(),
        items: z.array(z.json()),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ sourceProjectId, projectIds, target, kind, status, limit, offset }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.queryExternalReferences(sourceProjectId, {
        ...(projectIds === undefined ? {} : { projectIds }),
        ...(target === undefined ? {} : { target }),
        ...(kind === undefined ? {} : { referenceKind: kind }),
        ...(status === undefined ? {} : { status }),
        limit,
        offset,
        signal: request.mcpReq.signal,
      });
    }),
  );

  server.registerTool(
    "resolve_effective",
    {
      title: "解析继承后的有效值",
      description: "解析根内文件及节继承。默认省略与自身相同的 sourceSection/sourceKey/rawValue 及空 overridden；传 sectionsOnly=true 仅列节名和属性数。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          path: ProjectPathSchema,
          section: z.string().trim().min(1).max(512).optional(),
          sectionsOnly: z.boolean().default(false),
          full: z.boolean().default(false),
        })
        .strict(),
      outputSchema: z
        .object({
          path: z.string(),
          inheritanceOrder: z.array(z.string()),
          loadable: z.boolean(),
          sectionCount: z.number().int().nonnegative().optional(),
          propertyCount: z.number().int().nonnegative().optional(),
          sections: z.array(z.json()),
          properties: z.array(z.json()).optional(),
          diagnostics: z.array(z.json()),
        })
        .strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, path, section, sectionsOnly, full }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        const result = resolveEffective(index, path, section);
        if (sectionsOnly) {
          const counts = new Map<string, number>();
          for (const property of result.properties) {
            counts.set(property.section, (counts.get(property.section) ?? 0) + 1);
          }
          const orderIndex = new Map(result.inheritanceOrder.map((p, idx) => [p, idx]));
          return {
            path: result.path,
            loadable: result.loadable,
            inheritanceOrder: result.inheritanceOrder,
            sectionCount: result.sections.length,
            propertyCount: result.properties.length,
            sections: result.sections.map((item) => {
              const sourceIndex = orderIndex.get(item.path);
              return {
                name: item.name,
                ...(sourceIndex !== undefined ? { sourceIndex } : { path: item.path }),
                propertyCount: counts.get(item.name) ?? 0,
              };
            }),
            diagnostics: result.diagnostics,
          };
        }
        if (full) return result;
        return {
          ...result,
          properties: result.properties.map((property) => ({
            section: property.section,
            key: property.key,
            value: property.value,
            ...(property.rawValue !== property.value ? { rawValue: property.rawValue } : {}),
            sourcePath: property.sourcePath,
            ...(property.sourceSection !== property.section ? { sourceSection: property.sourceSection } : {}),
            ...(property.sourceKey !== property.key ? { sourceKey: property.sourceKey } : {}),
            range: property.range,
            ...(property.overridden.length > 0 ? { overridden: property.overridden } : {}),
          })),
        };
      }),
  );

  server.registerTool(
    "project_unit_actions",
    {
      title: "读取单位静态行动目录",
      description: "展开单位的 copyFrom 与目录 all-units.template，返回 action、hiddenAction 和 canBuild 的标题、描述、价格原文、生产目标、条件及属性来源证据。支持 kind/search 过滤与分页；timing=true 时查询定时分析。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          path: ProjectPathSchema.optional(),
          unitName: z.string().trim().min(1).max(512).optional(),
          name: z.string().trim().min(1).max(512).optional(),
          symbolId: z.string().trim().min(1).max(512).optional(),
          action: z.string().trim().min(1).max(512).optional(),
          kind: z.enum(["action", "hiddenAction", "build"]).optional(),
          search: z.string().trim().min(1).max(256).optional(),
          timing: z.boolean().default(false),
          paths: z.array(ProjectPathSchema).min(1).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).default(0),
        })
        .strict()
        .refine(
          (input) => {
            const count = [input.path, input.unitName, input.name, input.symbolId, input.paths].filter((value) => value !== undefined).length;
            return input.timing ? count <= 1 : count === 1 && input.paths === undefined;
          },
          { message: "只能提供一种单位选择器。timing 模式也可省略选择器或传入 paths 批量查询" },
        ),
      outputSchema: z
        .object({
          projectId: z.string(),
          projectHash: z.string(),
          static: z.literal(true),
          evaluation: z.literal("static"),
          logicBooleanEvaluated: z.literal(false),
          unit: z.object({ name: z.string(), path: z.string(), symbolId: z.string().nullable() }).strict().optional(),
          totalActions: z.number().int().nonnegative().optional(),
          actionCount: z.number().int().nonnegative().optional(),
          offset: z.number().int().nonnegative().optional(),
          hasMore: z.boolean().optional(),
          actions: z.array(z.json()).optional(),
          buildableUnits: z.array(z.json()).optional(),
          diagnostics: z.array(z.json()).optional(),
          notes: z.array(z.string()).optional(),
          timing: z.object({ ...PaginationOutputShape, items: z.array(z.json()), sources: z.array(z.json()) }).strict().optional(),
        })
        .strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, path, unitName, name, symbolId, action, kind, search, timing, paths, limit, offset }, request) => execute(async () => {
      const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
      const selector = {
        ...(path === undefined ? {} : { path }),
        ...(unitName === undefined ? {} : { unitName }),
        ...(name === undefined ? {} : { name }),
        ...(symbolId === undefined ? {} : { symbolId }),
        ...(action === undefined ? {} : { action }),
      };
      if (timing) {
        return queryProjectActionTiming(index, {
          ...selector,
          ...(paths === undefined ? {} : { paths }),
          limit: Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT),
          offset,
        });
      }
      const result = queryProjectUnitActions(index, selector);
      const searchLower = search?.toLocaleLowerCase("en");
      const filtered = result.actions.filter((item) => {
        if (kind !== undefined && item.kind !== kind) return false;
        if (searchLower !== undefined) {
          const hay = `${item.actionId}\0${item.section}\0${item.title ?? ""}\0${item.description ?? ""}\0${item.productionTarget ?? ""}`.toLocaleLowerCase("en");
          if (!hay.includes(searchLower)) return false;
        }
        return true;
      });
      const totalActions = filtered.length;
      const paged = limit === undefined ? filtered.slice(offset) : filtered.slice(offset, offset + limit);
      return {
        ...result,
        totalActions,
        actionCount: paged.length,
        ...(offset > 0 || limit !== undefined ? { offset, hasMore: offset + paged.length < totalActions } : {}),
        actions: paged.map((item) => ({
          actionId: item.actionId,
          stableId: item.stableId,
          kind: item.kind,
          hidden: item.hidden,
          section: item.section,
          ...(item.title !== null ? { title: item.title } : {}),
          ...(item.description !== null ? { description: item.description } : {}),
          ...(item.price !== null ? { price: item.price } : {}),
          ...(item.productionTarget !== null ? { productionTarget: item.productionTarget } : {}),
          ...(item.productionTargets.length > 1 ? { productionTargets: item.productionTargets } : {}),
          ...(item.visibleCondition !== null ? { visibleCondition: item.visibleCondition, visibility: item.visibility } : {}),
          ...(item.lockedCondition !== null ? { lockedCondition: item.lockedCondition, lock: item.lock } : {}),
          sourcePath: item.sourcePath,
          ...(item.sourcePaths.length > 1 || item.sourcePaths[0] !== item.sourcePath ? { sourcePaths: item.sourcePaths } : {}),
          inherited: item.inherited,
          ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
        })),
      };
    }),
  );

  server.registerTool(
    "get_diagnostics",
    {
      title: "读取项目诊断",
      description: "分页读取语法、类型、引用、素材、安全、兼容性和运行检查诊断，可按根内路径、严重度、类别或诊断码过滤。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          path: ProjectPathSchema.optional(),
          severity: z.enum(["info", "warning", "error"]).optional(),
          category: DiagnosticCategorySchema.optional(),
          code: z.string().trim().min(1).max(128).optional(),
          engineFatal: z.boolean().optional(),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, path, severity, category, code, engineFatal, limit, offset }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        return queryProject(index, {
          kind: "diagnostics",
          ...(path === undefined ? {} : { path }),
          ...(severity === undefined ? {} : { severity }),
          ...(category === undefined ? {} : { category }),
          ...(code === undefined ? {} : { code }),
          ...(engineFatal === undefined ? {} : { engineFatal }),
          limit,
          offset,
        });
      }),
  );

  server.registerTool(
    "list_assets",
    {
      title: "列出模组素材",
      description: "分页列出白名单项目根内已索引素材及其哈希和大小。电子表格只属于知识语料，永远不会作为素材或源码出现在这里。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          pathPrefix: ProjectPathSchema.optional(),
          query: z.string().trim().min(1).max(512).optional(),
          includeVisual: z.boolean().default(false),
          ...PaginationInputShape,
        })
        .strict(),
      outputSchema: JsonItemsOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, pathPrefix, query, includeVisual, limit, offset }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        return queryProject(index, {
          kind: "assets",
          ...(pathPrefix === undefined ? {} : { pathPrefix }),
          ...(query === undefined ? {} : { query }),
          includeVisual,
          limit,
          offset,
        });
      }),
  );

  server.registerTool(
    "describe_asset_visual",
    {
      title: "解释贴图像素与游戏显示",
      description:
        "读取栅格贴图头并展开有效继承消费者，结合切帧、主体/炮塔/Effect/Decal/Projectile 缩放、core.globalScale 与 core.radius 返回单帧、起止显示尺寸和运行时地块半径。普通地图默认 20 像素一地块；LogicBoolean 保留原文并标为未知。",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          path: ProjectPathSchema,
          tileSizePx: z.number().positive().max(1000).default(20),
          globalScale: z.number().positive().max(100).default(1),
          maxReferences: z.number().int().min(1).max(1000).default(20),
        })
        .strict(),
      outputSchema: AssetVisualOutputSchema,
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, path, tileSizePx, globalScale, maxReferences }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
        return runWithVisualActivity(index.root, { operation: "asset-visual", path }, () => compactAssetVisualForMcp(describeAssetVisual(index, path, { tileSizePx, globalScale, maxReferences })), { editIntent: false });
      }),
  );

  for (const definition of [
    ["visual_capabilities", "读取视觉操作契约与能力", "capabilities"] as const,
    ["visual_assets", "列出 visual 扩展可处理的素材", "assets"] as const,
    ["visual_references", "分页查找当前模组或本地参考库中的单位和贴图", "references"] as const,
    ["visual_inspect", "读取贴图、动画、透明度统计和可选预览", "inspect"] as const,
    ["visual_pixel_board", "创建、读取、绘制、撤销或导出像素画板", "pixel-board"] as const,
    ["visual_import_png", "将 Base64 PNG 导入为本地原稿", "import-png"] as const,
    ["visual_alpha_clean", "清除全透明像素隐藏颜色并保留原稿", "alpha-clean"] as const,
    ["visual_pixel_repair", "用本地 pixel-art-fixer 重建单帧像素候选", "pixel-repair"] as const,
    ["visual_frame_compare", "比较原版帧和预览帧并返回差值图", "frame-compare"] as const,
    ["visual_unit", "查看单位整图、动画单帧、贴花与分件合成，hiddenDecals 可临时隐藏贴花", "unit"] as const,
    ["visual_animate", "解析或生成动画视觉文档", "animate"] as const,
    ["visual_animation_edit", "预览和确认共享动画草稿", "animation-edit"] as const,
    ["visual_segment", "分割精灵图并生成图集索引", "segment"] as const,
    ["visual_extract", "自动或手动提取像素区域", "extract"] as const,
    ["visual_team_color", "执行绿色/队伍色转换", "team-color"] as const,
    ["visual_transform", "执行有序贴图变换管线", "transform"] as const,
    ["visual_pseudo_3d", "生成伪 3D 视觉预览", "pseudo-3d"] as const,
    ["visual_render", "渲染动画文档图层", "render"] as const,
    ["visual_effects", "模拟 Effect 生命周期", "effects"] as const,
    ["visual_encode_png", "将 RGBA wire 编码为 PNG", "encode-png"] as const,
    ["visual_decode_file", "解码项目图像文件", "decode-file"] as const,
    ["visual_effect_trace", "读取 Effect 链事件与递归诊断", "effect-trace"] as const,
    ["visual_effect_preview", "预览 Effect 时间轴", "effect-preview"] as const,
    ["visual_effect_edit", "预览和确认共享 Effect 草稿", "effect-edit"] as const,
    ["visual_effect_scenario", "按场景假设预览 Effect", "effect-scenario"] as const,
    ["visual_effect_atlas", "读取或编辑 Effect 图集裁帧", "effect-atlas"] as const,
    ["visual_motion_review", "生成动画、单位移动或 Effect 接触表预览", "motion-review"] as const,
    ["visual_create_plan", "生成 visual ChangePlan 与计划产物", "plan"] as const,
    ["visual_screenshot", "读取 visual GUI 窗口截图", "screenshot"] as const,
    ["visual_server", "管理 visual Web UI 服务", "serve"] as const,
  ]) {
    const [name, title, action] = definition;
    server.registerTool(
      name,
      {
        title,
        description: action === "effect-edit" || action === "animation-edit"
          ? `项目文件使用共享${action === "animation-edit" ? "动画" : " Effect"}草稿：read读取、preview预览、commit凭返回的confirmation确认，undo/redo/reload/close需sessionId和expectedRevision；均不写模组文件。`
          : action === "motion-review"
            ? "生成动画、单位移动或 Effect 故事板。kind=animation 查看动画全过程，kind=effect 指定 root 查看特效，动画与移动可用 hiddenDecals 隐藏全部或指定贴花。kind=walk 按原版规则模拟移动，允许无腿单位，duration 默认 2 秒。motion 可指定原版世界坐标起点、转向、加减速和水域。未指定动画且单位无显式动画而有腿时自动预览移动。PNG 作为 MCP 图像返回。"
            : action === "capabilities"
              ? "读取扩展的contractHash、操作schema、字段清单和预览限制。"
              : action === "screenshot"
                ? "capture请求当前GUI原位截图，inbox读取用户追加的截图；图像作为MCP image返回。"
                : visualDescriptions[action] ?? `调用 rwmod-visual 的 ${action} 动作；输入字段由扩展共享契约生成，options用于批量路径的参数包装。`,
        inputSchema: visualToolInputSchema(visualContracts[action], action, visualCapabilities["contractHash"]),
        outputSchema: VisualResultSchema,
        annotations: ["effect-edit", "animation-edit", "pixel-board", "import-png", "alpha-clean", "pixel-repair"].includes(action) ? { ...ReadOnlyAnnotations, readOnlyHint: false, idempotentHint: false } : ReadOnlyAnnotations,
      },
      async (value, request) => {
        try {
          const images: VisualImage[] = [];
          const raw = await runVisualAction(action, value, request.mcpReq.signal, images);
          const result = success(raw);
          const failed = raw["ok"] !== true;
          if (!failed && !images.length && action !== "screenshot") return result;
          return {
            ...(failed ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(result.structuredContent) }, ...images],
            structuredContent: result.structuredContent!,
          };
        } catch (error) {
          return failure(error);
        }
      },
    );
  }

  server.registerTool(
    "refresh_project_index",
    {
      title: "刷新项目只读索引",
      description: "重新扫描指定白名单项目并替换进程内缓存，只读取项目文件；不会执行 probe、修改模组或生成磁盘索引。",
      inputSchema: z.object({ projectId: ProjectIdSchema }).strict(),
      outputSchema: z
        .object({
          refreshed: z.literal(true),
          summary: z.json(),
        })
        .strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId }, request) =>
      execute(async () => ({
        refreshed: true,
        summary: summarizeProject(await context.refreshProjectIndex(projectId, request.mcpReq.signal)),
      })),
  );

  server.registerTool(
    "watch_project",
    {
      title: "管理项目自动索引 watcher",
      description: "启动、停止或读取白名单项目的只读文件 watcher。watcher 只在内存中刷新 ProjectIndex，不写模组、不直接修改 CodeGraph 数据库；MCP 配置默认启用。",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        action: z.enum(["start", "stop", "status"]).default("status"),
      }).strict(),
      outputSchema: z.object({
        projectRoot: z.string(),
        watching: z.boolean(),
        pending: z.boolean(),
        eventCount: z.number().int().nonnegative(),
        refreshCount: z.number().int().nonnegative(),
        lastEventAt: z.string().nullable(),
        lastRefreshAt: z.string().nullable(),
        lastError: z.string().nullable(),
      }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, action }, request) => execute(async () => {
      request.mcpReq.signal.throwIfAborted();
      return context.watchProject(projectId, action);
    }),
  );

  server.registerTool(
    "hooks_list",
    {
      title: "查看项目钩子",
      description: "查看本机已登记规则与自动模式，不运行项目程序。",
      inputSchema: z.object({ projectId: ProjectIdSchema }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId }) => execute(async () => hookStatus(await context.getProjectIndex(projectId))),
  );
  const hookQuery = {
    projectId: ProjectIdSchema, id: z.string().min(1).optional(), target: z.string().min(1).optional(),
    unit: z.string().min(1).optional(), section: z.string().min(1).optional(), key: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  };
  server.registerTool(
    "hooks_explain",
    {
      title: "解释项目钩子",
      description: "按规则、写槽、单位、节或键核对当前输入、缓存原因和写入目标。",
      inputSchema: z.object({ ...hookQuery, sectionPrefix: z.string().min(1).optional() }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, id, target, unit, section, key, sectionPrefix, limit }) => execute(async () => {
      if (!(id || target || unit || section || key)) throw new Error("请指定规则、包、写槽、单位、节或键");
      return hookStatus(await context.getProjectIndex(projectId), id, {
        ...(target && { target }), ...(unit && { unit }), ...(section && { section }), ...(key && { key }),
        ...(sectionPrefix && { sectionPrefix }), ...(limit && { limit }),
      });
    }),
  );
  server.registerTool(
    "hooks_graph",
    {
      title: "查看规则依赖图",
      description: "只读列出规则依赖及实际消费位置，不执行工具。",
      inputSchema: z.object(hookQuery).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId, id, target, unit, section, key, limit }) => execute(async () =>
      hookGraph(await context.getProjectIndex(projectId), id, {
        ...(target && { target }), ...(unit && { unit }), ...(section && { section }), ...(key && { key }), ...(limit && { limit }),
      })),
  );
  server.registerTool(
    "hooks_check",
    {
      title: "检查项目派生内容",
      description: "只读检查独立声明规则，外部工具及其下游在 report.skipped 列出。report.complete=false 表示未完整检查。",
      inputSchema: z.object({ projectId: ProjectIdSchema }).strict(),
      annotations: ReadOnlyAnnotations,
    },
    async ({ projectId }, request) =>
      execute(async () => {
        const index = await context.getProjectIndex(projectId, { refresh: true, signal: request.mcpReq.signal });
        const result = await prepareHookSync(index, "check", request.mcpReq.signal);
        if (!result.plan) return result;
        const { plan, ...summary } = result;
        return { ...summary, code: "RWMOD_HOOK_DRIFT", stale: true, operations: plan.operations };
      }),
  );

  if (changeProjectIds.size > 0) {
    const requireChangeProject = (projectId: string): void => {
      if (!changeProjectIds.has(projectId)) {
        throw new Error(`项目 ${projectId} 不在当前 MCP 连接可申请变更的项目范围`);
      }
    };

    server.registerTool(
      "hooks_sync",
      {
        title: "同步项目派生内容",
        description: "按本机授权对账。previewOnly 优先，仅预演时不应用。已登记 sync 或明确 apply 时可同轮应用。",
        inputSchema: z
          .object({ projectId: ProjectIdSchema, previewOnly: z.boolean().default(false), apply: z.boolean().optional(), full: z.boolean().default(false) })
          .strict(),
        annotations: MutatingAnnotations,
      },
      async ({ projectId, previewOnly, apply, full }, request) =>
        execute(async () => {
          requireChangeProject(projectId);
          const index = await context.getProjectIndex(projectId, { refresh: true, signal: request.mcpReq.signal });
          return syncHooks(index, "sync", {
            previewOnly, full,
            signal: request.mcpReq.signal,
            ...(apply === undefined ? {} : { apply }),
            applyPlan: (_, plan) => context.applyChangePlan(projectId, plan),
          });
        }),
    );

    server.registerTool(
      "change_plan",
      {
        title: "生成 RWMod 变更计划",
        description:
          "为当前 MCP 连接中的白名单项目生成受控 ChangePlan。预检包含候选文件和新增诊断，不写入模组；计划自动携带内置项目证据，不依赖 CodeGraph。批量重命名、二进制覆盖、版本迁移和目录全局模板必须列入 explicitActions；recipeIds 与 codeGraphEvidence 仅作可选增强。普通单位套模板应设置 [core] copyFrom。",
        inputSchema: z
          .object({
            projectId: ProjectIdSchema,
            intent: z.string().trim().min(1).max(2048),
            operations: z.array(z.json()).min(1).max(10_000).optional(),
            candidates: z.array(z.json()).min(1).max(10_000).optional(),
            explicitActions: ExplicitChangeActionSchema.array().max(4).default([]),
            recipe: z.string().trim().min(1).max(256).optional().describe("从内置或 local: 配方生成只新增的计划，与 operations、candidates 互斥"),
            recipeMap: z.json().optional().describe("配方单位名和路径映射，units、paths 分别按原值到新值填写"),
            recipeIds: z.array(z.string().trim().min(1).max(256)).max(3).default([]),
            codeGraphEvidence: z.array(z.string().trim().min(1).max(2048)).max(20).default([]),
            graphBridge: GraphBridgeEvidenceInputSchema,
          })
          .strict(),
        outputSchema: ChangePlanOutputSchema,
        annotations: ReadOnlyAnnotations,
      },
      async ({ projectId, intent, operations, candidates, recipe, recipeMap, explicitActions, recipeIds, codeGraphEvidence, graphBridge }, request) =>
        execute(async () => {
          request.mcpReq.signal.throwIfAborted();
          requireChangeProject(projectId);
          if ([candidates, operations, recipe].filter(item => item !== undefined).length !== 1)
            throw new Error("请选择 operations、candidates 或 recipe 之一");
          if (!recipe && recipeMap !== undefined) throw new Error("recipeMap 必须与 recipe 一起使用");
          const mapping = recipeMap === undefined ? undefined : parseRecipeMapping(recipeMap);
          if (recipe && recipeIds.length) throw new Error("recipe 自动提供来源 ID，无需另填 recipeIds");
          const index = await context.getProjectIndex(projectId, { refresh: true, signal: request.mcpReq.signal });
          const plan = await runWithVisualActivity(index.root, { operation: "change-plan" }, () => context.createChangePlan(
            projectId,
            {
              intent,
              operations: recipe ? compileRecipe(index, recipe, mapping)
                : candidates === undefined ? ChangeOperationSchema.array().parse(operations) : compileConfigCandidates(index, candidates),
              metadata: {
                ...(explicitActions.length === 0 ? {} : { explicitActions }),
                ...(mapping && { recipeMap: mapping }),
                ...(recipe ? { recipeIds: [recipe] } : recipeIds.length === 0 ? {} : { recipeIds }),
                ...(codeGraphEvidence.length === 0 ? {} : { codeGraphEvidence }),
                ...(graphBridge.length === 0 ? {} : { graphBridge: graphBridge as unknown as JsonValue }),
              },
            },
            request.mcpReq.signal, index,
          ));
          return { plan };
        }),
    );

    server.registerTool(
      "change_apply",
      {
        title: "应用 RWMod 变更计划",
        description:
          "应用完整计划，或用 planPath 引用模组根内 .rwmod/plans/ 的 JSON 计划。首次写入需要 authorizedPlanHash 为精确计划哈希。执行前重新校验项目权限、计划哈希、项目哈希、诊断基线和知识门禁；写入前创建历史快照，新增错误时自动回滚。",
        inputSchema: z.object({ projectId: ProjectIdSchema, plan: z.json().optional(), planPath: ProjectPathSchema.optional(), authorizedPlanHash: z.string().regex(/^[0-9a-f]{64}$/u).optional() }).strict(),
        outputSchema: ChangeApplyOutputSchema,
        annotations: MutatingAnnotations,
      },
      async ({ projectId, plan, planPath, authorizedPlanHash }, request) =>
        execute(async () => {
          request.mcpReq.signal.throwIfAborted();
          requireChangeProject(projectId);
          const index = await context.getProjectIndex(projectId, { signal: request.mcpReq.signal });
          if ((plan === undefined) === (planPath === undefined)) throw new Error("必须提供 plan 或 planPath 中的一项");
          const relativePlan = planPath?.replaceAll("\\", "/");
          if (relativePlan !== undefined && (!relativePlan.startsWith(".rwmod/plans/") || !/\.json$/iu.test(relativePlan) || /[:]|[ .](?:\/|$)/u.test(relativePlan.slice(".rwmod/plans/".length)))) throw new Error("planPath 必须指向 .rwmod/plans/ 内的 JSON 计划");
          const raw = relativePlan === undefined ? plan : JSON.parse((await readFile(await resolveWritableInsideRoot(index.root, relativePlan), "utf8")).replace(/^\uFEFF/u, "")) as unknown;
          const parsedPlan = ChangePlanSchema.parse(raw);
          const result = await runWithVisualActivity(index.root, { operation: "change-apply" }, () => context.applyChangePlan(projectId, parsedPlan, authorizedPlanHash));
          if (!result.applied) throw new ChangeApplyError(result);
          const { diagnostics, ...summary } = result;
          return { ...summary, ...summarizeChangeDiagnostics(parsedPlan.baselineDiagnostics, diagnostics), diagnosticsQuery: { tool: "get_diagnostics", projectId } };
        }),
    );
  }

  return server;
}

export type { ProjectReferenceKind, ProjectSymbolKind };
