import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { canonicalJson, type EvidenceRecord, type FactRecord, type JsonValue } from "@rwmod/schema";
import {
  createBuiltinCandidate,
  createCandidate,
  createStructuredCandidate,
  specIdFor,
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

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArray(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

interface JsonEntry {
  readonly section: string;
  readonly subSection?: string;
  readonly entry: Readonly<Record<string, unknown>>;
  readonly locator: string;
}

function collectEntries(root: unknown): readonly JsonEntry[] {
  const rootObject = object(root);
  const sections = rootObject?.["sections"];
  if (!Array.isArray(sections)) return [];
  const output: JsonEntry[] = [];
  sections.forEach((sectionValue, sectionIndex) => {
    const section = object(sectionValue);
    if (section === undefined) return;
    const sectionName = string(section["section"]) ?? "[unknown]";
    const directEntries = section["entries"];
    if (Array.isArray(directEntries)) {
      directEntries.forEach((entryValue, entryIndex) => {
        const entry = object(entryValue);
        if (entry !== undefined) {
          output.push({
            section: sectionName,
            entry,
            locator: `/sections/${sectionIndex}/entries/${entryIndex}`,
          });
        }
      });
    }
    const subSections = section["subSections"];
    if (!Array.isArray(subSections)) return;
    subSections.forEach((subSectionValue, subSectionIndex) => {
      const subSection = object(subSectionValue);
      const entries = subSection?.["entries"];
      if (!Array.isArray(entries)) return;
      entries.forEach((entryValue, entryIndex) => {
        const entry = object(entryValue);
        if (entry !== undefined) {
          const subSectionName = string(subSection?.["subSection"]);
          output.push({
            section: sectionName,
            ...(subSectionName === undefined ? {} : { subSection: subSectionName }),
            entry,
            locator: `/sections/${sectionIndex}/subSections/${subSectionIndex}/entries/${entryIndex}`,
          });
        }
      });
    });
  });
  return output;
}

interface NormalizedJsonCode {
  readonly identifier: string;
  readonly annotations: readonly string[];
}

type JsonEntryClassification =
  | { readonly kind: "property"; readonly sections: readonly string[] }
  | { readonly kind: "builtin"; readonly category: string }
  | {
      readonly kind: "structured";
      readonly factKind: "value" | "syntax";
      readonly category: string;
      readonly identity?: string;
    };

const ACTION_BUILTIN_SUBSECTIONS: Readonly<Record<string, string>> = {
  "单位位置和移动": "logic-unit-position",
  "单位统计": "logic-unit-stat",
  "杂项": "logic-unit-misc",
  "单位引用": "logic-unit-reference",
  "标记功能": "logic-marker-function",
  "全局功能": "logic-global-function",
};

const LOGIC_OPERATORS = new Set([
  "true",
  "false",
  "if",
  "and",
  "or",
  "not",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "!=",
  "+",
  "-",
  "/",
  "*",
  "%",
  "^",
  "()",
]);

const PRICE_RESOURCE_IDENTIFIERS = new Set([
  "credits",
  "energy",
  "hp",
  "shield",
  "ammo",
  "setFlag",
  "unsetFlag",
  "hasFlag",
  "hasMissingFlag",
]);

function normalizedJsonCode(raw: string): NormalizedJsonCode {
  const source = raw.trim();
  const annotation = /^(.*\S)（([^）]+)）$/u.exec(source);
  if (annotation?.[1] !== undefined && annotation[2] !== undefined) {
    return {
      identifier: annotation[1].normalize("NFKC").trim(),
      annotations: [`来源键标注：${annotation[2].normalize("NFKC").trim()}`],
    };
  }
  return { identifier: source.normalize("NFKC"), annotations: [] };
}

function declaredSections(raw: string): readonly string[] {
  const matches = [...raw.matchAll(/\[([^\]]+)\]/gu)]
    .map((match) => match[1]?.trim())
    .filter((value): value is string => value !== undefined && value.length > 0);
  return matches.length === 0 ? [raw] : [...new Set(matches)];
}

function sectionHasBase(sections: readonly string[], base: string): boolean {
  const expected = base.toLocaleLowerCase("en");
  return sections.some((section) => {
    const normalized = section.normalize("NFKC").trim().toLocaleLowerCase("en");
    return normalized === expected || normalized.startsWith(`${expected}_`);
  });
}

function classifyJsonEntry(
  item: JsonEntry,
  code: string,
  correctExamples: readonly string[],
): JsonEntryClassification {
  const sections = declaredSections(item.section);
  const syntaxCategory = structuredSyntaxCategory(code);
  if (syntaxCategory !== undefined) {
    return { kind: "structured", factKind: "syntax", category: syntaxCategory };
  }
  if (sectionHasBase(sections, "comment")) {
    if (item.subSection === "特殊单位") return { kind: "builtin", category: "special-unit" };
    return {
      kind: "structured",
      factKind: "value",
      category: "built-in-sound-set",
      identity: "default-sounds",
    };
  }
  if (sectionHasBase(sections, "template")) {
    if (code === "IGNORE") return { kind: "builtin", category: "special-value" };
    return {
      kind: "structured",
      factKind: "syntax",
      category: structuredSyntaxCategory(code) ?? "template-expression",
    };
  }
  if (sectionHasBase(sections, "placementRule") && PRICE_RESOURCE_IDENTIFIERS.has(code)) {
    return { kind: "builtin", category: "price-resource" };
  }
  if (sectionHasBase(sections, "action") || sectionHasBase(sections, "hiddenAction")) {
    const builtinCategory = item.subSection === undefined
      ? undefined
      : ACTION_BUILTIN_SUBSECTIONS[item.subSection];
    if (builtinCategory !== undefined) return { kind: "builtin", category: builtinCategory };
    if (item.subSection === "结果-设置自定义目标") {
      if (LOGIC_OPERATORS.has(code)) return { kind: "builtin", category: "logic-operator" };
      const examples = correctExamples.join("\n");
      if (/spawnProjectiles/iu.test(examples)) {
        return { kind: "structured", factKind: "syntax", category: "spawn-projectile-parameter" };
      }
      if (/spawnUnits\s*:/iu.test(examples)) {
        return { kind: "structured", factKind: "syntax", category: "spawn-unit-parameter" };
      }
      if (code === "techLevel") {
        return { kind: "structured", factKind: "syntax", category: "special-unit-parameter" };
      }
    }
  }
  return { kind: "property", sections };
}

export class JsonCodeTableAdapter implements SourceAdapter {
  readonly kinds = ["codeTableJson"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const text = await readFile(definition.path, "utf8");
    const parsed: unknown = JSON.parse(text);
    const entries = collectEntries(parsed);
    const facts: FactRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = [];
    const ignored: IgnoredRecord[] = [];
    const logicalPath = `sources/${basename(definition.path)}`;
    const primaryVersion = definition.gameVersions[0]?.version ?? "1.15";
    const contextsByBaseId = new Map<string, Set<string>>();
    const seenDeclarations = new Set<string>();

    const acceptCandidate = (
      candidate: { readonly fact: FactRecord; readonly evidence: EvidenceRecord },
      locator: string,
    ): void => {
      const declaration = canonicalJson({
        specId: candidate.fact.specId,
        aliases: candidate.fact.aliases,
        valueType: candidate.fact.valueType,
        constraints: candidate.fact.constraints,
        examples: candidate.fact.examples,
        description: candidate.fact.semantics.description,
      });
      if (seenDeclarations.has(declaration)) {
        ignored.push({ sourceId: definition.sourceId, locator, reason: "duplicate" });
        return;
      }
      seenDeclarations.add(declaration);
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    };

    for (const item of entries) {
      const rawCode = string(item.entry["code"]);
      if (rawCode === undefined || rawCode.trim().length === 0) continue;
      const code = normalizedJsonCode(rawCode).identifier;
      const correctExamples = stringArray(item.entry["correct_examples"]);
      const classification = classifyJsonEntry(item, code, correctExamples);
      if (classification.kind !== "property") continue;
      for (const section of classification.sections) {
        const baseId = specIdFor(primaryVersion, section, code);
        const contexts = contextsByBaseId.get(baseId) ?? new Set<string>();
        contexts.add(item.subSection ?? "");
        contextsByBaseId.set(baseId, contexts);
      }
    }

    if (entries.length === 0) {
      rejections.push(rejection(definition.sourceId, "$", "unsupportedShape", text.slice(0, 2_048)));
    }

    for (const item of entries) {
      const rawCode = string(item.entry["code"]);
      const description = stringArray(item.entry["description"]).join("\n").trim();
      const excerpt = JSON.stringify(item.entry);
      const unsafeReason = classifyUnsafeContent(excerpt);
      if (unsafeReason !== undefined) {
        rejections.push(rejection(definition.sourceId, item.locator, unsafeReason, excerpt));
        continue;
      }
      if (rawCode === undefined || rawCode.trim().length === 0) {
        rejections.push(rejection(definition.sourceId, item.locator, "missingIdentifier", excerpt));
        continue;
      }
      const normalizedCode = normalizedJsonCode(rawCode);
      const code = normalizedCode.identifier;
      const translation = string(item.entry["translation"]);
      const valueType = string(item.entry["valueType"]);
      const constraints = [...stringArray(item.entry["constraints"]), ...normalizedCode.annotations];
      const correctExamples = stringArray(item.entry["correct_examples"]);
      const incorrectExamples = stringArray(item.entry["incorrect_examples"]);
      const semanticDescription = description.length === 0 ? `来源未提供 ${code} 的语义说明` : description;
      const classification = classifyJsonEntry(item, code, correctExamples);
      const locator = {
        logicalPath,
        startByte: 0,
        endByte: Buffer.byteLength(text, "utf8"),
        jsonPointer: item.locator,
      };
      if (classification.kind === "property") {
        for (const section of classification.sections) {
          const baseId = specIdFor(primaryVersion, section, code);
          const hasContextCollision = (contextsByBaseId.get(baseId)?.size ?? 0) > 1;
          const syntaxContext = hasContextCollision && item.subSection !== undefined ? [item.subSection] : [];
          acceptCandidate(createCandidate({
            definition,
            section,
            key: code,
            ...(translation === undefined ? {} : { translation }),
            description: semanticDescription,
            ...(valueType === undefined ? {} : { valueType }),
            constraints,
            correctExamples,
            incorrectExamples,
            ...(syntaxContext.length === 0 ? {} : { syntaxContext }),
            excerpt,
            locator,
          }), item.locator);
        }
      } else if (classification.kind === "builtin") {
        acceptCandidate(createBuiltinCandidate({
          definition,
          category: classification.category,
          identifier: code,
          ...(translation === undefined ? {} : { translation }),
          description: semanticDescription,
          ...(valueType === undefined ? {} : { valueType }),
          constraints,
          correctExamples,
          incorrectExamples,
          excerpt,
          locator,
        }), item.locator);
      } else {
        acceptCandidate(createStructuredCandidate({
          definition,
          kind: classification.factKind,
          category: classification.category,
          identifier: code,
          ...(classification.identity === undefined ? {} : { identity: classification.identity }),
          ...(translation === undefined ? {} : { translation }),
          description: semanticDescription,
          ...(valueType === undefined ? {} : { valueType }),
          constraints,
          correctExamples,
          incorrectExamples,
          excerpt,
          locator,
          phase: "parse",
        }), item.locator);
      }
    }

    const source = await createSourceRecord(definition, contentHash, {
      rootName: string(object(parsed)?.["name"]) ?? null,
      observedEntries: entries.length,
      expandedFactCount: facts.length,
    } satisfies Readonly<Record<string, JsonValue>>);
    const result: AdapterResult = {
      source,
      facts,
      evidence,
      rejections,
      ignored,
      accounting: accounting(
        facts.length + rejections.length + ignored.length,
        facts.length,
        rejections.length,
        ignored.length,
      ),
    };
    assertAccounting(result);
    return result;
  }
}
