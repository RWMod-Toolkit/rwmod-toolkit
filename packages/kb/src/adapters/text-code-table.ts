import { readFile } from "node:fs/promises";
import { basename, extname, parse as parsePath } from "node:path";
import { canonicalJson, type EvidenceRecord, type FactRecord, type JsonValue } from "@rwmod/schema";
import { parse as parseDelimited } from "csv-parse/sync";
import {
  createBuiltinCandidate,
  createCandidate,
  createStructuredCandidate,
  normalizeValueType,
  structuredSyntaxCategory,
} from "../fact-factory.js";
import { classifyUnsafeContent, rejection } from "../security.js";
import { accounting, assertAccounting, createSourceRecord } from "../source.js";
import type {
  AdapterResult,
  IgnoredRecord,
  RejectionRecord,
  SourceAdapter,
  SourceDefinition,
} from "../types.js";

const PROPERTY_IDENTIFIER = "[@A-Za-z][A-Za-z0-9_.{}\\[\\]#-]*(?:\\s+[A-Za-z][A-Za-z0-9_.{}\\[\\]#-]*)?";
const ENTRY_PATTERN = new RegExp(`^\\s*(${PROPERTY_IDENTIFIER})\\s*[:=](.*)$`, "u");
const BUILTIN_LINE_ENTRY_PATTERN = /^\s*([@A-Za-z][A-Za-z0-9_.{}\[\]#/-]*)\s*[:：=](.*)$/u;
const SECTION_PATTERN = /^\s*\[([^\]]+)\]\s*$/u;
const PROPERTY_CODE_PATTERN = new RegExp(`^${PROPERTY_IDENTIFIER}$`, "u");
const BUILTIN_CODE_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_.{}-]*(?:\([^)]*\))?|[<>!=+*/%-]{1,2})$/u;
const INLINE_VALUE_TYPE_PATTERN =
  /(?:值类型|类型|value\s*type)\s*(?:为|是|[:：])?\s*((?:logic\s*boolean|boolean|bool|integer|int(?:\(price\))?|float|number|string(?:\(s\))?|unitref(?:\s*\/\s*unittype)?|unit\s*ref|unittype|turretref|turret\s*ref|projectileref|projectile\s*ref|spawnprojectileref|effectref|effect\s*ref|animationref|animation\s*ref|actionref|action\s*ref|resref|price(?:\(s\))?|resources?|customprice|customresource|fileref|filesref|file(?:\(s\))?(?:\s*\(ini\))?|png\s*file|image|color|memory|message|tags?))/iu;
const MAX_MULTILINE_RECORD_LINES = 20;
const MAX_RECORD_SIZE = 1_000_000;

interface TextLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface TabularRecord {
  readonly cells: readonly string[];
  readonly raw: string;
  readonly row: number;
}

interface DelimitedRecord {
  readonly record: readonly string[];
  readonly raw?: string;
  readonly info: {
    readonly lines: number;
  };
}

interface SectionContext {
  readonly section: string;
  readonly sectionPatterns?: readonly string[];
  readonly builtinCategory?: string;
}

const EXACT_SECTION_CONTEXTS: Readonly<Record<string, SectionContext>> = {
  "action/hiddenaction_动作/隐藏动作": {
    section: "action/hiddenAction",
    sectionPatterns: ["action_*", "hiddenAction_*"],
  },
  "leg/arm_腿与门": {
    section: "leg/arm",
    sectionPatterns: ["leg_*", "arm_*"],
  },
  "build_建造": { section: "builtin:legacy-build", builtinCategory: "legacy-build" },
  "logical boolean_逻辑布尔": {
    section: "builtin:logic-boolean",
    builtinCategory: "logic-boolean",
  },
  "优先级控制经济节省项_仅对单": {
    section: "builtin:legacy-hidden",
    builtinCategory: "legacy-hidden",
  },
  "节名称": { section: "builtin:value-type", builtinCategory: "value-type" },
};

const KNOWN_EXACT_SECTIONS = new Set(["core", "graphics", "attack", "movement", "ai", "mod", "music"]);
const KNOWN_NAMED_SECTIONS = new Set([
  "turret",
  "projectile",
  "action",
  "hiddenaction",
  "effect",
  "leg",
  "arm",
  "animation",
  "attachment",
  "decal",
  "global_resource",
  "resource",
  "placementrule",
  "template",
  "comment",
  "canbuild",
  "vanilladexunit",
  "vanillaunit",
]);

const CANONICAL_NAMED_SECTION_BASES: Readonly<Record<string, string>> = {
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

function contextForSection(rawSection: string): SectionContext {
  const normalized = rawSection.normalize("NFKC").trim();
  const special = EXACT_SECTION_CONTEXTS[normalized.toLocaleLowerCase("en")];
  return special ?? { section: normalized };
}

function normalizedSectionBase(rawSection: string): string {
  const normalized = rawSection
    .normalize("NFKC")
    .trim()
    .replace(/^\[/u, "")
    .replace(/\]$/u, "")
    .toLocaleLowerCase("en");
  const knownBases = [...KNOWN_EXACT_SECTIONS, ...KNOWN_NAMED_SECTIONS]
    .sort((left, right) => right.length - left.length);
  return knownBases.find((base) => normalized === base || normalized.startsWith(`${base}_`)) ?? normalized;
}

function isKnownSection(rawSection: string): boolean {
  const context = contextForSection(rawSection);
  if (context.sectionPatterns !== undefined || context.builtinCategory !== undefined) return true;
  const base = normalizedSectionBase(rawSection);
  return KNOWN_EXACT_SECTIONS.has(base) || KNOWN_NAMED_SECTIONS.has(base);
}

function canonicalHeadingPattern(rawSection: string): string {
  const base = normalizedSectionBase(rawSection);
  const named = CANONICAL_NAMED_SECTION_BASES[base];
  return named === undefined ? base : `${named}_*`;
}

function lineOffsets(text: string): readonly TextLine[] {
  const output: TextLine[] = [];
  let byteOffset = 0;
  const parts = text.split(/(\r\n|\n|\r)/u);
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index] ?? "";
    const ending = parts[index + 1] ?? "";
    const length = Buffer.byteLength(line, "utf8");
    output.push({ text: line, start: byteOffset, end: byteOffset + length });
    byteOffset += length + Buffer.byteLength(ending, "utf8");
  }
  return output;
}

function parseDelimitedRecords(text: string, quote?: null): readonly DelimitedRecord[] {
  return parseDelimited(text, {
    delimiter: "\t",
    bom: true,
    info: true,
    raw: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    max_record_size: MAX_RECORD_SIZE,
    ...(quote === null ? { quote: null } : {}),
  }) as unknown as readonly DelimitedRecord[];
}

function withoutRecordEnding(raw: string): string {
  return raw.replace(/(?:\r\n|\n|\r)$/u, "");
}

function tabularRecords(text: string): readonly TabularRecord[] {
  const records = parseDelimitedRecords(text);
  const output: TabularRecord[] = [];
  let previousEndLine = 0;

  for (const record of records) {
    const startLine = previousEndLine + 1;
    const endLine = record.info.lines;
    previousEndLine = endLine;
    const raw = record.raw ?? record.record.join("\t");
    if (endLine - startLine + 1 <= MAX_MULTILINE_RECORD_LINES || !raw.includes("\t")) {
      output.push({ cells: record.record, raw: withoutRecordEnding(raw), row: startLine });
      continue;
    }

    // 异常三引号可能吞并数百行；关闭引号语义后逐物理行恢复核算，不静默丢失后续条目。
    const fallback = parseDelimitedRecords(raw, null);
    let nestedEndLine = 0;
    for (const nested of fallback) {
      const nestedStartLine = nestedEndLine + 1;
      nestedEndLine = nested.info.lines;
      output.push({
        cells: nested.record,
        raw: withoutRecordEnding(nested.raw ?? nested.record.join("\t")),
        row: startLine + nestedStartLine - 1,
      });
    }
  }
  return output;
}

function defaultSection(logicalPath: string): SectionContext {
  const stem = parsePath(basename(logicalPath)).name.toLocaleLowerCase("en");
  const sections: Readonly<Record<string, SectionContext>> = {
    action: { section: "action_NAME" },
    ai: { section: "ai" },
    animation: { section: "animation_NAME" },
    attachment: { section: "attachment_NAME" },
    attack: { section: "attack" },
    comment: { section: "comment_NAME" },
    core: { section: "core" },
    deacl: { section: "decal_NAME" },
    effect: { section: "effect_NAME" },
    global_resource: { section: "global_resource_NAME" },
    graphics: { section: "graphics" },
    "leg arm": { section: "leg_NAME" },
    movement: { section: "movement" },
    placementrule: { section: "placementRule_NAME" },
    projectile: { section: "projectile_NAME" },
    resource: { section: "resource_NAME" },
    template: { section: "template_NAME" },
    turret: { section: "turret_NAME" },
    "logic boolean": { section: "builtin:logic-boolean", builtinCategory: "logic-boolean" },
    "price resource": { section: "builtin:price-resource", builtinCategory: "price-resource" },
    "spawn projectiles line": {
      section: "builtin:spawn-projectiles-line",
      builtinCategory: "spawn-projectiles-line",
    },
    "spawn units line": { section: "builtin:spawn-units-line", builtinCategory: "spawn-units-line" },
  };
  return sections[stem] ?? { section: "unknown" };
}

function sectionFromHeading(cells: readonly string[]): SectionContext | undefined {
  const headingText = cells.slice(0, 4).join(" ").normalize("NFKC");
  const sectionMatches = [...headingText.matchAll(/\[([A-Za-z][A-Za-z0-9_#-]*)\]/gu)];
  if (sectionMatches.length > 0) {
    const residue = headingText
      .replace(/\[[A-Za-z][A-Za-z0-9_#-]*\]/gu, "")
      .replace(/\bsection\b/giu, "");
    const rawSections = sectionMatches
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined && isKnownSection(value));
    if (rawSections.length > 0 && !/[A-Za-z0-9_@]/u.test(residue)) {
      const contexts = rawSections.map(contextForSection);
      const patterns = [...new Set(
        contexts.flatMap((context) => context.sectionPatterns ?? [canonicalHeadingPattern(context.section)]),
      )];
      return patterns.length === 1
        ? contexts[0]
        : { section: patterns.join("/"), sectionPatterns: patterns };
    }
  }

  const normalizedHeading = headingText
    .trim()
    .replace(/^[#\s-]+/u, "")
    .replace(/[：:]$/u, "")
    .toLocaleLowerCase("en");
  const builtinHeadings: readonly [string, string][] = [
    ["路径点类型", "waypoint-type"],
    ["逻辑参数", "logic-parameter"],
    ["单位引用", "logic-unit-reference"],
    ["标记功能", "logic-marker-function"],
    ["全局功能", "logic-global-function"],
    ["内置效果", "effect"],
    ["特殊单位", "special-unit"],
    ["特殊参数", "spawn-parameter"],
  ];
  for (const [label, category] of builtinHeadings) {
    if (normalizedHeading.includes(label)) {
      return { section: `builtin:${category}`, builtinCategory: category };
    }
  }

  const first = (cells[0] ?? "").trim().toLocaleLowerCase("en");
  if (first === "逻辑条件" || normalizedHeading.includes("logicboolean")) {
    return { section: "builtin:logic-boolean", builtinCategory: "logic-boolean" };
  }
  if (first === "刷兵") {
    return { section: "builtin:spawn-units-line", builtinCategory: "spawn-units-line" };
  }
  if (first === "刷弹") {
    return { section: "builtin:spawn-projectiles-line", builtinCategory: "spawn-projectiles-line" };
  }
  if (first === "价格/资源") {
    return { section: "builtin:price-resource", builtinCategory: "price-resource" };
  }
  return undefined;
}

function cleanedCode(raw: string): string | undefined {
  const code = raw.trim().replace(/[:=]\s*$/u, "").trim();
  return PROPERTY_CODE_PATTERN.test(code) && hasBalancedPatternDelimiters(code) ? code : undefined;
}

function hasBalancedPatternDelimiters(code: string): boolean {
  const stack: string[] = [];
  for (const character of code) {
    if (character === "[" || character === "{") {
      stack.push(character);
    } else if (character === "]") {
      if (stack.pop() !== "[") return false;
    } else if (character === "}") {
      if (stack.pop() !== "{") return false;
    }
  }
  return stack.length === 0;
}

function cleanedBuiltin(raw: string): string | undefined {
  const code = raw.trim().replace(/[:=]\s*$/u, "").trim();
  return BUILTIN_CODE_PATTERN.test(code) ? code : undefined;
}

function isHeader(cells: readonly string[]): boolean {
  const first = (cells[0] ?? "").trim();
  return first === "代码" || first.startsWith("#") || first === "补充一些杂项";
}

function recordText(cells: readonly string[]): string {
  return cells.map((cell) => cell.trim()).filter(Boolean).join(" | ");
}

function inlineValueType(description: string): string | undefined {
  return INLINE_VALUE_TYPE_PATTERN.exec(description)?.[1];
}

function propertyCandidates(
  context: SectionContext,
  input: Omit<Parameters<typeof createCandidate>[0], "section" | "sectionPatterns">,
): readonly ReturnType<typeof createCandidate>[] {
  const patterns = context.sectionPatterns ?? [context.section];
  return patterns.map((section) => createCandidate({ ...input, section }));
}

function contextHasBase(context: SectionContext, base: string): boolean {
  const expected = base.toLocaleLowerCase("en");
  return (context.sectionPatterns ?? [context.section]).some((section) => {
    const normalized = section.normalize("NFKC").trim().replace(/^\[/u, "").replace(/\]$/u, "").toLocaleLowerCase("en");
    return normalized === expected || normalized.startsWith(`${expected}_`);
  });
}

function templateSyntaxIdentifier(raw: string): string | undefined {
  const identifier = raw.replace(/[:=]\s*$/u, "").normalize("NFKC").trim();
  return /^(?:@[A-Za-z][A-Za-z0-9_.-]*(?:\s+[A-Za-z][A-Za-z0-9_.-]*)?|\$\{[^}]+\}|%\{[^}]+\}|""".+""")$/u
    .test(identifier)
    ? identifier
    : undefined;
}

function canonicalSyntaxIdentifier(identifier: string): string {
  const directive = /^(@(?:memory|define|global))\s+\S+$/iu.exec(identifier);
  return directive?.[1] === undefined ? identifier : `${directive[1]} X`;
}

function sourceSectionConstraints(context: SectionContext): readonly string[] {
  return (context.sectionPatterns ?? [context.section]).map((pattern) => `来源登记分区：[${pattern}]`);
}

function inferredTemplateValueType(value: string): string | undefined {
  const trimmed = value.trim();
  if (/^(?:true|false)$/iu.test(trimmed)) return "boolean";
  if (/^-?\d+$/u.test(trimmed)) return "integer";
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)s$/iu.test(trimmed)) return "time";
  if (/^-?(?:\d+\.\d*|\.\d+)$/u.test(trimmed)) return "float";
  if (/^(?:if\s+|self\.|not\s+)/iu.test(trimmed)) return "logicBoolean";
  if (/^(?:ROOT:|CORE:|SHARED:|SHADOW:|AUTO$)|\.(?:png|jpg|jpeg|webp|ogg|wav)$/iu.test(trimmed)) {
    return "file";
  }
  if (/^(?:credits\s*=|[A-Za-z][A-Za-z0-9_]*\s*=)/u.test(trimmed)) return "resource";
  return undefined;
}

function parseIniTemplateEntries(
  definition: SourceDefinition,
  text: string,
  logicalPath: string,
): ParsedTextEntries {
  const lines = lineOffsets(text);
  const facts: FactRecord[] = [];
  const evidence: EvidenceRecord[] = [];
  const rejections: RejectionRecord[] = [];
  const ignored: IgnoredRecord[] = [];
  let section = contextForSection("unknown");
  let pendingComments: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const locator = `${logicalPath}:line:${index + 1}`;
    const trimmed = line.text.trim();
    if (trimmed.length === 0) {
      pendingComments = [];
      ignored.push({ sourceId: definition.sourceId, locator, reason: "empty" });
      continue;
    }
    const unsafeReason = classifyUnsafeContent(trimmed);
    if (unsafeReason !== undefined) {
      pendingComments = [];
      rejections.push(rejection(definition.sourceId, locator, unsafeReason, trimmed));
      continue;
    }
    const sectionMatch = SECTION_PATTERN.exec(line.text);
    if (sectionMatch !== null) {
      section = contextForSection(sectionMatch[1] ?? "unknown");
      pendingComments = [];
      ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      continue;
    }

    const disabled = /^#(?=\S)/u.test(trimmed);
    if (trimmed.startsWith("#") && !disabled) {
      const comment = trimmed.slice(1).trim();
      pendingComments = comment.length === 0 ? [] : [...pendingComments, comment];
      ignored.push({ sourceId: definition.sourceId, locator, reason: "comment" });
      continue;
    }
    const assignment = disabled ? trimmed.slice(1) : line.text;
    const match = ENTRY_PATTERN.exec(assignment);
    if (match === null) {
      pendingComments = [];
      ignored.push({ sourceId: definition.sourceId, locator, reason: "narrative" });
      continue;
    }
    const key = match[1] ?? "";
    const value = (match[2] ?? "").trim();
    const example = `${key}:${value}`;
    const status = disabled ? "备用" : "启用";
    const description = pendingComments.length > 0
      ? `${pendingComments.join("；")}。模板${status}示例为 ${example}；该记录用于核对键所在分区和值形态，不代表引擎默认值。`
      : `模板在 [${section.section}] 中给出${status}示例 ${example}；该记录只用于核对键所在分区和值形态，不代表引擎默认值或完整语义。`;
    const inferredType = inferredTemplateValueType(value);
    const syntaxCategory = structuredSyntaxCategory(key);
    const candidates = syntaxCategory === undefined
      ? propertyCandidates(section, {
          definition,
          key,
          description,
          ...(inferredType === undefined ? {} : { valueType: inferredType }),
          correctExamples: [example],
          excerpt: line.text,
          locator: { logicalPath, startByte: line.start, endByte: line.end },
        })
      : [createStructuredCandidate({
          definition,
          kind: "syntax",
          category: syntaxCategory,
          identifier: canonicalSyntaxIdentifier(key),
          description,
          ...(inferredType === undefined ? {} : { valueType: inferredType }),
          constraints: sourceSectionConstraints(section),
          correctExamples: [example],
          excerpt: line.text,
          locator: { logicalPath, startByte: line.start, endByte: line.end },
          phase: "parse",
        })];
    for (const candidate of candidates) {
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    }
    pendingComments = [];
  }
  return {
    facts,
    evidence,
    rejections,
    ignored,
    observed: facts.length + rejections.length + ignored.length,
    format: "iniTemplate",
  };
}

function parseLineEntries(
  definition: SourceDefinition,
  text: string,
  logicalPath: string,
): ParsedTextEntries {
  const lines = lineOffsets(text);
  const facts: FactRecord[] = [];
  const evidence: EvidenceRecord[] = [];
  const rejections: RejectionRecord[] = [];
  const ignored: IgnoredRecord[] = [];
  let section = defaultSection(logicalPath);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const locator = `${logicalPath}:line:${index + 1}`;
    const trimmed = line.text.trim();
    if (trimmed.length === 0) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "empty" });
      continue;
    }
    const unsafeReason = classifyUnsafeContent(trimmed);
    if (unsafeReason !== undefined) {
      rejections.push(rejection(definition.sourceId, locator, unsafeReason, trimmed));
      continue;
    }
    if (trimmed.startsWith("#") || trimmed.startsWith(";") || trimmed.startsWith("//")) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "comment" });
      continue;
    }
    const sectionMatch = SECTION_PATTERN.exec(line.text);
    if (sectionMatch !== null) {
      section = contextForSection(sectionMatch[1] ?? "unknown");
      ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      continue;
    }
    if (/^(?:#{1,6}\s+|以下|值类型说明|游戏的一些重要知识)/u.test(trimmed)) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      continue;
    }
    const match = section.builtinCategory === undefined
      ? ENTRY_PATTERN.exec(line.text)
      : BUILTIN_LINE_ENTRY_PATTERN.exec(line.text);
    if (match === null) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "narrative" });
      continue;
    }
    const key = match[1] ?? "";
    if (!hasBalancedPatternDelimiters(key)) {
      rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", line.text));
      continue;
    }
    const inlineDescription = (match[2] ?? "").trim();
    const narrative: string[] = [];
    let endIndex = index;
    for (let candidateIndex = index + 1; candidateIndex < lines.length; candidateIndex += 1) {
      const candidateLine = lines[candidateIndex]!;
      const candidateText = candidateLine.text.trim();
      if (
        candidateText.length === 0 ||
        SECTION_PATTERN.test(candidateLine.text) ||
        /^(?:#|;|\/\/|以下|值类型说明|游戏的一些重要知识)/u.test(candidateText) ||
        classifyUnsafeContent(candidateText) !== undefined
      ) {
        break;
      }
      const nextEntry = section.builtinCategory === undefined
        ? ENTRY_PATTERN.test(candidateLine.text)
        : BUILTIN_LINE_ENTRY_PATTERN.test(candidateLine.text);
      if (nextEntry) break;
      narrative.push(candidateText);
      ignored.push({
        sourceId: definition.sourceId,
        locator: `${logicalPath}:line:${candidateIndex + 1}`,
        reason: "narrative",
      });
      endIndex = candidateIndex;
    }
    const meaningfulNarrative = narrative.filter((item) => !/^(?:例|示例)\s*[:：]?$/u.test(item));
    const description = meaningfulNarrative.length > 0 ? meaningfulNarrative.join(" ") : inlineDescription;
    if (description.length === 0) {
      rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", line.text));
      continue;
    }
    const valueType = inlineValueType(description);
    const excerpt = lines.slice(index, endIndex + 1).map((item) => item.text).join("\n");
    const endByte = lines[endIndex]?.end ?? line.end;
    const syntaxCategory = structuredSyntaxCategory(key);
    if (syntaxCategory !== undefined) {
      const identifier = canonicalSyntaxIdentifier(key);
      const isDeclarationExample = identifier !== key;
      const syntaxDescription = syntaxCategory === "memory-directive" && isDeclarationExample && meaningfulNarrative.length === 0
        ? `来源给出单位内存声明示例 ${key}:${inlineDescription}；该记录说明 @memory 的名称与类型书写形式。`
        : description;
      const candidate = createStructuredCandidate({
        definition,
        kind: "syntax",
        category: syntaxCategory,
        identifier,
        description: syntaxDescription,
        ...(valueType === undefined ? {} : { valueType }),
        constraints: sourceSectionConstraints(section),
        ...(isDeclarationExample && inlineDescription.length > 0
          ? { correctExamples: [`${key}:${inlineDescription}`] }
          : {}),
        excerpt,
        locator: { logicalPath, startByte: line.start, endByte },
        phase: "parse",
      });
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    } else if (section.builtinCategory !== undefined) {
      const declaredType = section.builtinCategory === "value-type"
        ? normalizeValueType(key.split("/")[0])
        : normalizeValueType(valueType);
      const candidate = createBuiltinCandidate({
        definition,
        category: section.builtinCategory,
        identifier: key,
        description,
        ...(declaredType === "unknown" ? {} : { valueType: declaredType }),
        ...(narrative.length > 0 && inlineDescription.length > 0
          ? { correctExamples: [`${key}:${inlineDescription}`] }
          : {}),
        excerpt,
        locator: { logicalPath, startByte: line.start, endByte },
      });
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    } else {
      for (const candidate of propertyCandidates(section, {
        definition,
        key,
        description,
        ...(valueType === undefined ? {} : { valueType }),
        ...(narrative.length > 0 && inlineDescription.length > 0
          ? { correctExamples: [`${key}:${inlineDescription}`] }
          : {}),
        excerpt,
        locator: { logicalPath, startByte: line.start, endByte },
      })) {
        facts.push(candidate.fact);
        evidence.push(candidate.evidence);
      }
    }
    index = endIndex;
  }
  return {
    facts,
    evidence,
    rejections,
    ignored,
    observed: facts.length + rejections.length + ignored.length,
    format: "line",
  };
}

function parseTabularEntries(
  definition: SourceDefinition,
  records: readonly TabularRecord[],
  logicalPath: string,
): ParsedTextEntries {
  const facts: FactRecord[] = [];
  const evidence: EvidenceRecord[] = [];
  const rejections: RejectionRecord[] = [];
  const ignored: IgnoredRecord[] = [];
  let section = defaultSection(logicalPath);
  const semanticPayloads = new Map<string, string>();

  for (const record of records) {
    const locator = `${logicalPath}:record:${record.row}`;
    const text = record.raw.trim();
    if (record.cells.every((cell) => cell.trim().length === 0)) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "empty" });
      continue;
    }
    const unsafeReason = classifyUnsafeContent(text);
    if (unsafeReason !== undefined) {
      rejections.push(rejection(definition.sourceId, locator, unsafeReason, text));
      continue;
    }
    if (/^(?:#|;|\/\/)/u.test(text)) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "comment" });
      continue;
    }
    if (isHeader(record.cells)) {
      ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      continue;
    }

    const description = (record.cells[2] ?? "").trim();
    const rawCode = record.cells[0] ?? "";
    const inlineSection = SECTION_PATTERN.exec(description)?.[1];
    const normalizedRawCode = rawCode.normalize("NFKC").trim().toLocaleLowerCase("en");
    if (
      inlineSection !== undefined &&
      isKnownSection(inlineSection) &&
      normalizedRawCode === normalizedSectionBase(inlineSection)
    ) {
      section = contextForSection(inlineSection);
      ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      continue;
    }
    const templateIdentifier = templateSyntaxIdentifier(rawCode);
    const syntaxCategory = templateIdentifier === undefined
      ? undefined
      : structuredSyntaxCategory(templateIdentifier);
    const key = templateIdentifier ?? (section.builtinCategory === undefined
      ? cleanedCode(rawCode)
      : cleanedBuiltin(record.cells[0] ?? ""));
    if (key === undefined || description.length === 0) {
      const nextSection = sectionFromHeading(record.cells);
      if (nextSection !== undefined) {
        section = nextSection;
        ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
      } else if (key !== undefined || record.cells.slice(1).some((cell) => cell.trim().length > 0)) {
        const reason = key === undefined ? "missingIdentifier" : "unsupportedShape";
        rejections.push(rejection(definition.sourceId, locator, reason, recordText(record.cells)));
      } else {
        ignored.push({ sourceId: definition.sourceId, locator, reason: "narrative" });
      }
      continue;
    }

    const translation = (record.cells[1] ?? "").trim();
    const example = (record.cells[3] ?? "").trim();
    const valueType = (record.cells[4] ?? "").trim();
    if (example.length > 0) {
      const semanticPayload = canonicalJson({ description, example });
      const previousKey = semanticPayloads.get(semanticPayload);
      if (previousKey !== undefined && previousKey !== key) {
        rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", recordText(record.cells)));
        continue;
      }
      semanticPayloads.set(semanticPayload, key);
    }
    const common = {
      definition,
      ...(translation.length === 0 ? {} : { translation }),
      description,
      ...(valueType.length === 0 ? {} : { valueType }),
      ...(example.length === 0 ? {} : { correctExamples: [example] }),
      excerpt: text,
      locator: { logicalPath, row: record.row },
    };
    const candidates = templateIdentifier !== undefined && syntaxCategory !== undefined
        ? [createStructuredCandidate({
            ...common,
            kind: "syntax",
            category: syntaxCategory,
            identifier: canonicalSyntaxIdentifier(templateIdentifier),
            constraints: sourceSectionConstraints(section),
            phase: "parse",
          })]
      : section.builtinCategory !== undefined
        ? [createBuiltinCandidate({
            ...common,
            category: section.builtinCategory,
            identifier: key,
          })]
        : contextHasBase(section, "template") && key === "IGNORE"
          ? [createBuiltinCandidate({ ...common, category: "special-value", identifier: key })]
          : contextHasBase(section, "global_resource") && key === "X" && /resources?/iu.test(valueType)
            ? [createBuiltinCandidate({ ...common, category: "price-resource", identifier: key })]
            : propertyCandidates(section, {
                ...common,
                key,
              });
    for (const candidate of candidates) {
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    }
  }

  return {
    facts,
    evidence,
    rejections,
    ignored,
    observed: facts.length + rejections.length + ignored.length,
    format: "tsv",
  };
}

export interface ParsedTextEntries {
  readonly facts: readonly FactRecord[];
  readonly evidence: readonly EvidenceRecord[];
  readonly rejections: readonly RejectionRecord[];
  readonly ignored: readonly IgnoredRecord[];
  readonly observed: number;
  readonly format: "line" | "tsv" | "iniTemplate";
}

function factDeclarationKey(fact: FactRecord): string {
  return canonicalJson({
    specId: fact.specId,
    kind: fact.kind,
    originalIdentifier: fact.originalIdentifier,
    aliases: fact.aliases,
    appliesTo: fact.appliesTo,
    sectionPatterns: fact.sectionPatterns,
    syntaxContext: fact.syntaxContext,
    valueType: fact.valueType,
    defaultValue: fact.defaultValue ?? null,
    constraints: fact.constraints,
    examples: fact.examples,
    semantics: fact.semantics,
    relationships: fact.relationships,
  } as JsonValue);
}

function duplicateLocator(evidence: EvidenceRecord): string {
  const locator = evidence.locator;
  const path = locator.path ?? "source";
  if (locator.jsonPointer !== undefined) return `${path}:${locator.jsonPointer}`;
  if (locator.row !== undefined) return `${path}:record:${locator.row}`;
  if (locator.range !== undefined) return `${path}:byte:${locator.range.startByte}`;
  return path;
}

export function deduplicateParsedTextEntries(
  parsed: ParsedTextEntries,
  seenDeclarations: Set<string> = new Set(),
): ParsedTextEntries {
  const evidenceById = new Map(parsed.evidence.map((item) => [item.evidenceId, item]));
  const facts: FactRecord[] = [];
  const evidence: EvidenceRecord[] = [];
  const ignored = [...parsed.ignored];
  for (const fact of parsed.facts) {
    const evidenceId = fact.evidenceIds[0];
    const itemEvidence = evidenceId === undefined ? undefined : evidenceById.get(evidenceId);
    if (itemEvidence === undefined) throw new Error(`文本事实缺少对应证据：${fact.specId}`);
    const declaration = factDeclarationKey(fact);
    if (seenDeclarations.has(declaration)) {
      ignored.push({
        sourceId: itemEvidence.sourceId,
        locator: duplicateLocator(itemEvidence),
        reason: "duplicate",
      });
      continue;
    }
    seenDeclarations.add(declaration);
    facts.push(fact);
    evidence.push(itemEvidence);
  }
  return { ...parsed, facts, evidence, ignored };
}

export function parseTextEntries(
  definition: SourceDefinition,
  text: string,
  logicalPath: string,
): ParsedTextEntries {
  if (
    definition.kind === "codeTableText" &&
    new Set([".ini", ".template"]).has(extname(logicalPath).toLocaleLowerCase("en"))
  ) {
    return parseIniTemplateEntries(definition, text, logicalPath);
  }
  if (text.includes("\t")) {
    const records = tabularRecords(text);
    if (records.some((record) => record.cells.length >= 3)) {
      return parseTabularEntries(definition, records, logicalPath);
    }
  }
  return parseLineEntries(definition, text, logicalPath);
}

export class TextCodeTableAdapter implements SourceAdapter {
  readonly kinds = ["codeTableText"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const text = await readFile(definition.path, "utf8");
    const logicalPath = `sources/${basename(definition.path)}`;
    const parsed = deduplicateParsedTextEntries(parseTextEntries(definition, text, logicalPath));

    const source = await createSourceRecord(definition, contentHash, {
      observedRecords: parsed.observed,
      textFormat: parsed.format,
      parser: parsed.format === "tsv"
        ? "csv-parse"
        : parsed.format === "iniTemplate"
          ? "rwmod-ini-template"
          : "rwmod-line",
    });
    const result: AdapterResult = {
      source,
      facts: parsed.facts,
      evidence: parsed.evidence,
      rejections: parsed.rejections,
      ignored: parsed.ignored,
      accounting: accounting(
        parsed.observed,
        parsed.facts.length,
        parsed.rejections.length,
        parsed.ignored.length,
      ),
    };
    assertAccounting(result);
    return result;
  }
}
