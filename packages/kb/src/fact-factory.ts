import {
  EvidenceRecordSchema,
  FactRecordSchema,
  SCHEMA_VERSION,
  makeStableId,
  sha256,
  type EvidenceRecord,
  type FactRecord,
  type FactValueTypeSchema,
} from "@rwmod/schema";
import type { z } from "zod";
import type { SourceDefinition } from "./types.js";

const TYPE_ALIASES: Readonly<Record<string, z.infer<typeof FactValueTypeSchema>>> = {
  bool: "boolean",
  boolean: "boolean",
  int: "integer",
  integer: "integer",
  float: "float",
  number: "float",
  logicinteger: "logicInteger",
  "logic integer": "logicInteger",
  logicfloat: "logicFloat",
  "logic float": "logicFloat",
  logicnumber: "logicFloat",
  "logic number": "logicFloat",
  string: "string",
  "string(s)": "string",
  localestring: "string",
  time: "time",
  timeref: "time",
  color: "color",
  hexcolor: "color",
  image: "file",
  "png file": "file",
  "png file(图像文件)": "file",
  "sound ref": "file",
  resref: "resource",
  price: "resource",
  "price(s)": "resource",
  "int(price)": "resource",
  resources: "resource",
  customprice: "resource",
  customresource: "resource",
  resourceref: "resourceRef",
  "resource ref": "resourceRef",
  logicboolean: "logicBoolean",
  "logic boolean": "logicBoolean",
  fileref: "file",
  "file(s) (ini)": "fileList",
  filesref: "fileList",
  unitref: "unitRef",
  "unit ref": "unitRef",
  unittype: "unitRef",
  "unitref/unittype": "unitRef",
  unitlist: "unitRef",
  units: "unitRef",
  nameref: "unitRef",
  turretref: "turretRef",
  "turret ref": "turretRef",
  projectileref: "projectileRef",
  "projectile ref": "projectileRef",
  spawnprojectileref: "projectileRef",
  effectref: "effectRef",
  "effect ref": "effectRef",
  animationref: "animationRef",
  "animation ref": "animationRef",
  actionref: "actionRef",
  "action ref": "actionRef",
  "action refs": "actionRef",
  actions: "actionRef",
  sectionref: "sectionRef",
  keyref: "keyRef",
  tagref: "tagRef",
  tags: "tagRef",
  memory: "memory",
  message: "message",
  unitevent: "unitEvent",
  spawnunitlist: "spawnUnitList",
  spawnprojectilelist: "spawnProjectileList",
};

const EXACT_SECTION_ALIASES: Readonly<Record<string, string>> = {
  "core_核心": "core",
  "graphics_图像": "graphics",
  "attack_攻击": "attack",
  "movement_移动": "movement",
  "ai_人机": "ai",
  "projectile_抛射体": "projectile_*",
  "turret_炮塔": "turret_*",
  "effect_效果": "effect_*",
  "animation_动画": "animation_*",
  "attachment_附属槽": "attachment_*",
  "decal_贴花": "decal_*",
  "comment_文本": "comment_*",
};

const NAMED_SECTION_BASES: Readonly<Record<string, string>> = {
  turret: "turret",
  projectile: "projectile",
  action: "action",
  hiddenaction: "hiddenAction",
  effect: "effect",
  leg: "leg",
  arm: "arm",
  animation: "animation",
  attachment: "attachment",
  decal: "decal",
  global_resource: "global_resource",
  resource: "resource",
  placementrule: "placementRule",
  template: "template",
  comment: "comment",
  canbuild: "canBuild",
  vanilladexunit: "vanillaDexUnit",
  vanillaunit: "vanillaUnit",
};

const EXACT_SECTION_BASES: Readonly<Record<string, string>> = {
  core: "core",
  graphics: "graphics",
  attack: "attack",
  movement: "movement",
  ai: "ai",
  mod: "mod",
  music: "music",
};

function sectionBase(
  normalized: string,
  aliases: Readonly<Record<string, string>>,
): string | undefined {
  const names = Object.keys(aliases).sort((left, right) => right.length - left.length);
  for (const name of names) {
    if (normalized === name || normalized.startsWith(`${name}_`)) return aliases[name];
  }
  return undefined;
}

function normalizeSection(section: string): string {
  const stripped = section.normalize("NFKC").trim().replace(/^\[/u, "").replace(/\]$/u, "");
  const normalized = stripped.toLocaleLowerCase("en");
  const exact = EXACT_SECTION_ALIASES[normalized];
  if (exact !== undefined) return exact;
  const exactBase = sectionBase(normalized, EXACT_SECTION_BASES);
  if (exactBase !== undefined) return exactBase;
  const namedBase = sectionBase(normalized, NAMED_SECTION_BASES);
  if (namedBase !== undefined) return `${namedBase}_*`;
  return stripped;
}

function normalizedKey(value: string): string {
  return value.normalize("NFC").trim().replaceAll(" ", "_");
}

function normalizedPropertyKey(value: string): string {
  return canonicalPropertyIdentifier(value).replaceAll(" ", "_");
}

function canonicalPropertyIdentifier(value: string): string {
  const normalized = value
    .normalize("NFC")
    .trim()
    .replace(/_(?:\[language\]|\{lang\}|language)$/iu, "_[LANG]");
  const indexedKeyframe = /^(arm|leg|turret)X_Xs$/iu.exec(normalized);
  if (indexedKeyframe !== null) return `${indexedKeyframe[1]!.toLocaleLowerCase("en")}#_[time]`;
  if (/^body_Xs$/iu.test(normalized)) return "body_[time]";
  if (/^effect(?:#?_\[time\]|_Xs)$/iu.test(normalized)) return "effect#_[time]";
  if (normalized === "displayPRefixInHUD") return "displayPrefixInHUD";
  if (normalized === "displayTextPRefix") return "displayTextPrefix";
  if (normalized === "RefundAllQueuedItems") return "refundAllQueuedItems";
  if (normalized === "switchtoteam") return "switchToTeam";
  if (normalized === "Image") return "image";
  if (normalized === "alwayStartDirAtZero") return "alwaysStartDirAtZero";
  return normalized;
}

function normalizedSyntaxContext(values: readonly string[]): string {
  const normalized = values
    .map((value) =>
      value
        .normalize("NFKC")
        .trim()
        .toLocaleLowerCase("en")
        .replace(/[^\p{L}\p{N}_.-]+/gu, "_"),
    )
    .filter((value) => value.length > 0)
    .join("+");
  if (normalized.length === 0) return `context_${sha256(values.join("\0")).slice(0, 12)}`;
  if (normalized.length <= 80) return normalized;
  return `${normalized.slice(0, 64)}_${sha256(normalized).slice(0, 12)}`;
}

function normalizedBuiltinCategory(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{N}_.-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return normalized.length > 0 ? normalized : `category_${sha256(value).slice(0, 12)}`;
}

export function specIdFor(
  version: string,
  section: string,
  key: string,
  syntaxContext: readonly string[] = [],
): string {
  const base = `rwmod:${version}:property:${normalizeSection(section).toLocaleLowerCase("en")}.${normalizedPropertyKey(key)}`;
  return syntaxContext.length === 0 ? base : `${base}@${normalizedSyntaxContext(syntaxContext)}`;
}

export function builtinSpecIdFor(version: string, category: string, key: string): string {
  return `rwmod:${version}:builtin:${normalizedBuiltinCategory(category)}.${normalizedKey(key)}`;
}

export function structuredSpecIdFor(
  version: string,
  kind: "value" | "syntax" | "behavior",
  category: string,
  key: string,
): string {
  return `rwmod:${version}:${kind}:${normalizedBuiltinCategory(category)}.${normalizedKey(key)}`;
}

export function sectionSpecIdFor(version: string, pattern: string): string {
  return `rwmod:${version}:section:${normalizedKey(normalizeSectionPattern(pattern)).toLocaleLowerCase("en")}`;
}

function normalizeSectionPattern(section: string): string {
  const normalized = normalizeSection(section);
  return normalized.endsWith("_") ? `${normalized}*` : normalized;
}

export function normalizeValueType(value: string | undefined): z.infer<typeof FactValueTypeSchema> {
  if (value === undefined) return "unknown";
  const normalized = value.trim().toLocaleLowerCase("en").replace(/\s+/gu, " ");
  const exact = TYPE_ALIASES[normalized];
  if (exact !== undefined) return exact;
  if (/\bresources?\b.*\bcode name\b/u.test(normalized)) return "resourceRef";
  if (normalized.includes("price") || normalized.includes("resref")) return "resource";
  if (/\b(?:float|int)\s*\/\s*s\b/u.test(normalized) || normalized.includes("timeref")) return "time";
  if (normalized.replaceAll(" ", "").includes("logicinteger")) return "logicInteger";
  if (/logic(?:float|number)/u.test(normalized.replaceAll(" ", ""))) return "logicFloat";
  if (normalized.startsWith("int")) return "integer";
  if (normalized.startsWith("float")) return "float";
  if (normalized.replaceAll(" ", "").includes("logicboolean")) return "logicBoolean";
  if (normalized.includes("png") || normalized.includes("image") || normalized.includes("sound")) return "file";
  if (normalized.includes("file")) return /files|list|\(s\)/u.test(normalized) ? "fileList" : "file";
  if (normalized.includes("projectile")) return "projectileRef";
  if (normalized.includes("turret")) return "turretRef";
  if (normalized.includes("animation")) return "animationRef";
  if (normalized.includes("effect")) return "effectRef";
  if (normalized.includes("action")) return "actionRef";
  if (normalized.includes("unit")) return "unitRef";
  if (normalized.includes("tag")) return "tagRef";
  return "unknown";
}

export type StructuredSyntaxCategory =
  | "memory-directive"
  | "template-directive"
  | "multiline-text"
  | "template-expression";

export function structuredSyntaxCategory(identifier: string): StructuredSyntaxCategory | undefined {
  const normalized = identifier.normalize("NFKC").trim();
  if (/^@memory(?:\s|$)/iu.test(normalized)) return "memory-directive";
  if (normalized.startsWith("@")) return "template-directive";
  if (normalized.startsWith('"""')) return "multiline-text";
  if (/^[%$]\{[^}]+\}/u.test(normalized)) return "template-expression";
  return undefined;
}

export interface CandidateLocator {
  readonly logicalPath?: string;
  readonly startByte?: number;
  readonly endByte?: number;
  readonly sheet?: string;
  readonly row?: number;
  readonly jsonPointer?: string;
}

export interface CandidateInput {
  readonly definition: SourceDefinition;
  readonly section: string;
  readonly key: string;
  readonly translation?: string;
  readonly description: string;
  readonly valueType?: string;
  readonly constraints?: readonly string[];
  readonly correctExamples?: readonly string[];
  readonly incorrectExamples?: readonly string[];
  readonly syntaxContext?: readonly string[];
  readonly sectionPatterns?: readonly string[];
  readonly excerpt: string;
  readonly locator: CandidateLocator;
}

function createSemanticEvidence(input: {
  readonly definition: SourceDefinition;
  readonly specId: string;
  readonly description: string;
  readonly excerpt: string;
  readonly locator: CandidateLocator;
}): EvidenceRecord {
  const locatorIdentity = {
    sourceId: input.definition.sourceId,
    specId: input.specId,
    path: input.locator.logicalPath ?? null,
    startByte: input.locator.startByte ?? null,
    sheet: input.locator.sheet ?? null,
    row: input.locator.row ?? null,
    jsonPointer: input.locator.jsonPointer ?? null,
  };
  return EvidenceRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    evidenceId: makeStableId("evidence", locatorIdentity),
    factId: input.specId,
    sourceId: input.definition.sourceId,
    kind: "semanticSource",
    claim: input.description,
    supports: true,
    confidence: 0.5,
    excerpt: input.excerpt.slice(0, 16_384),
    excerptHash: sha256(input.excerpt),
    locator: {
      ...(input.locator.logicalPath === undefined ? {} : { path: input.locator.logicalPath }),
      ...(input.locator.startByte === undefined || input.locator.endByte === undefined
        ? {}
        : { range: { startByte: input.locator.startByte, endByte: input.locator.endByte } }),
      ...(input.locator.sheet === undefined ? {} : { sheet: input.locator.sheet }),
      ...(input.locator.row === undefined ? {} : { row: input.locator.row }),
      ...(input.locator.jsonPointer === undefined ? {} : { jsonPointer: input.locator.jsonPointer }),
    },
    gameVersions: input.definition.gameVersions,
  });
}

export function createCandidate(input: CandidateInput): {
  readonly fact: FactRecord;
  readonly evidence: EvidenceRecord;
} {
  const primaryVersion = input.definition.gameVersions[0]?.version ?? "1.15";
  const sectionPatterns = (input.sectionPatterns ?? [input.section]).map(normalizeSectionPattern);
  const specSection = sectionPatterns.length === 1 ? sectionPatterns[0]! : input.section;
  const specId = specIdFor(primaryVersion, specSection, input.key, input.syntaxContext);
  const originalIdentifier = canonicalPropertyIdentifier(input.key);
  const evidence = createSemanticEvidence({
    definition: input.definition,
    specId,
    description: input.description,
    excerpt: input.excerpt,
    locator: input.locator,
  });
  const fact = FactRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    specId,
    kind: "property",
    originalIdentifier,
    aliases: {
      zh: input.translation === undefined || input.translation.length === 0 ? [] : [input.translation],
      en: [...new Set([originalIdentifier, input.key])],
    },
    appliesTo: input.definition.gameVersions,
    sectionPatterns,
    syntaxContext: input.syntaxContext ?? [],
    valueType: normalizeValueType(input.valueType),
    constraints: input.constraints ?? [],
    examples: {
      correct: input.correctExamples ?? [],
      incorrect: input.incorrectExamples ?? [],
    },
    semantics: {
      phase: "unknown",
      conditions: [],
      description: input.description,
    },
    relationships: [],
    status: "candidate",
    sourceIds: [input.definition.sourceId],
    evidenceIds: [evidence.evidenceId],
    conflictIds: [],
  });
  return { fact, evidence };
}


export interface BuiltinCandidateInput {
  readonly definition: SourceDefinition;
  readonly category: string;
  readonly identifier: string;
  readonly translation?: string;
  readonly description?: string;
  readonly valueType?: string;
  readonly constraints?: readonly string[];
  readonly correctExamples?: readonly string[];
  readonly incorrectExamples?: readonly string[];
  readonly excerpt: string;
  readonly locator: CandidateLocator;
}

export function createBuiltinCandidate(input: BuiltinCandidateInput): {
  readonly fact: FactRecord;
  readonly evidence: EvidenceRecord;
} {
  const primaryVersion = input.definition.gameVersions[0]?.version ?? "1.15";
  const specId = builtinSpecIdFor(primaryVersion, input.category, input.identifier);
  const description = input.description?.trim() || (input.translation === undefined
    ? `内置项 ${input.identifier}，来源分类：${input.category}`
    : `${input.translation}；内置项分类：${input.category}`);
  const evidence = createSemanticEvidence({
    definition: input.definition,
    specId,
    description,
    excerpt: input.excerpt,
    locator: input.locator,
  });
  const fact = FactRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    specId,
    kind: "builtin",
    originalIdentifier: input.identifier,
    aliases: {
      zh: input.translation === undefined || input.translation.length === 0 ? [] : [input.translation],
      en: [input.identifier],
    },
    appliesTo: input.definition.gameVersions,
    sectionPatterns: [`builtin:${input.category}`],
    valueType: normalizeValueType(input.valueType),
    constraints: input.constraints ?? [],
    examples: { correct: input.correctExamples ?? [], incorrect: input.incorrectExamples ?? [] },
    semantics: {
      phase: "unknown",
      conditions: [],
      description,
    },
    relationships: [],
    status: "candidate",
    sourceIds: [input.definition.sourceId],
    evidenceIds: [evidence.evidenceId],
    conflictIds: [],
  });
  return { fact, evidence };
}


export interface SectionCandidateInput {
  readonly definition: SourceDefinition;
  readonly alias: string;
  readonly pattern: string;
  readonly translation?: string;
  readonly description?: string;
  readonly excerpt: string;
  readonly locator: CandidateLocator;
}

export function createSectionCandidate(input: SectionCandidateInput): {
  readonly fact: FactRecord;
  readonly evidence: EvidenceRecord;
} {
  const primaryVersion = input.definition.gameVersions[0]?.version ?? "1.15";
  const pattern = normalizeSectionPattern(input.pattern);
  const specId = sectionSpecIdFor(primaryVersion, pattern);
  const description = input.description ?? (pattern.endsWith("*")
    ? `可带名称后缀的 [${pattern}] 分区。`
    : `[${pattern}] 分区。`);
  const evidence = createSemanticEvidence({
    definition: input.definition,
    specId,
    description,
    excerpt: input.excerpt,
    locator: input.locator,
  });
  const aliases = [...new Set([input.alias, input.pattern, pattern])].filter((value) => value.length > 0);
  const fact = FactRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    specId,
    kind: "section",
    originalIdentifier: input.alias,
    aliases: {
      zh: input.translation === undefined || input.translation.length === 0 ? [] : [input.translation],
      en: aliases,
    },
    appliesTo: input.definition.gameVersions,
    sectionPatterns: [pattern],
    syntaxContext: [],
    valueType: "sectionRef",
    constraints: [],
    examples: { correct: [`[${pattern.replace(/\*$/u, "example")}]`], incorrect: [] },
    semantics: {
      phase: "parse",
      conditions: [],
      description,
    },
    relationships: [],
    status: "candidate",
    sourceIds: [input.definition.sourceId],
    evidenceIds: [evidence.evidenceId],
    conflictIds: [],
  });
  return { fact, evidence };
}

export interface StructuredCandidateInput {
  readonly definition: SourceDefinition;
  readonly kind: "value" | "syntax" | "behavior";
  readonly category: string;
  readonly identifier: string;
  readonly identity?: string;
  readonly translation?: string;
  readonly description: string;
  readonly valueType?: string;
  readonly sectionPatterns?: readonly string[];
  readonly constraints?: readonly string[];
  readonly correctExamples?: readonly string[];
  readonly incorrectExamples?: readonly string[];
  readonly phase?: string;
  readonly excerpt: string;
  readonly locator: CandidateLocator;
}

export function createStructuredCandidate(input: StructuredCandidateInput): {
  readonly fact: FactRecord;
  readonly evidence: EvidenceRecord;
} {
  const primaryVersion = input.definition.gameVersions[0]?.version ?? "1.15";
  const specId = structuredSpecIdFor(
    primaryVersion,
    input.kind,
    input.category,
    input.identity ?? input.identifier,
  );
  const evidence = createSemanticEvidence({
    definition: input.definition,
    specId,
    description: input.description,
    excerpt: input.excerpt,
    locator: input.locator,
  });
  const fact = FactRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    specId,
    kind: input.kind,
    originalIdentifier: input.identifier,
    aliases: {
      zh: input.translation === undefined || input.translation.length === 0 ? [] : [input.translation],
      en: [input.identifier],
    },
    appliesTo: input.definition.gameVersions,
    sectionPatterns: input.sectionPatterns ?? [`assistant:${input.category}`],
    syntaxContext: [],
    valueType: normalizeValueType(input.valueType),
    constraints: input.constraints ?? [],
    examples: { correct: input.correctExamples ?? [], incorrect: input.incorrectExamples ?? [] },
    semantics: {
      phase: input.phase ?? "unknown",
      conditions: [],
      description: input.description,
    },
    relationships: [],
    status: "candidate",
    sourceIds: [input.definition.sourceId],
    evidenceIds: [evidence.evidenceId],
    conflictIds: [],
  });
  return { fact, evidence };
}
