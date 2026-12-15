import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type EvidenceRecord, type FactRecord, type JsonValue } from "@rwmod/schema";
import {
  createBuiltinCandidate,
  createCandidate,
  createSectionCandidate,
  createStructuredCandidate,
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

const DATABASE_FILES = {
  sections: "dataBaseSection.json",
  keys: "dataBaseKey.json",
  values: "dataBaseValue.json",
} as const;

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function escapeJsonPointer(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function pointer(...segments: readonly string[]): string {
  return `/${segments.map(escapeJsonPointer).join("/")}`;
}

function parameterConstraints(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => `可选参数：${item.trim()}`);
}

function nestedEntryCount(value: Readonly<Record<string, unknown>> | undefined): number {
  if (value === undefined) return 0;
  let count = 0;
  for (const child of Object.values(value)) count += Object.keys(object(child) ?? {}).length;
  return count;
}

function normalizeSectionPattern(pattern: string): string {
  const normalized = pattern.trim().replace(/^\[/u, "").replace(/\]$/u, "");
  return normalized.endsWith("_") ? `${normalized}*` : normalized;
}

function sectionPatternLookup(
  sections: Readonly<Record<string, unknown>> | undefined,
): ReadonlyMap<string, string> {
  const patterns = new Map<string, string>();
  for (const [alias, rawPattern] of Object.entries(sections ?? {})) {
    const pattern = string(rawPattern)?.trim();
    if (pattern === undefined || pattern.length === 0) continue;
    patterns.set(alias.toLocaleLowerCase("en"), pattern);
    const base = pattern.endsWith("_") ? pattern.slice(0, -1) : pattern;
    patterns.set(base.toLocaleLowerCase("en"), pattern);
  }
  return patterns;
}

function resolveSectionPatterns(section: string, lookup: ReadonlyMap<string, string>): readonly string[] {
  return [...new Set(
    section
      .split("/")
      .map((alias) => alias.trim())
      .filter((alias) => alias.length > 0)
      .map((alias) => normalizeSectionPattern(lookup.get(alias.toLocaleLowerCase("en")) ?? alias)),
  )];
}

async function readDatabase(root: string, fileName: string): Promise<{
  readonly text: string;
  readonly value: unknown;
}> {
  const text = await readFile(join(root, fileName), "utf8");
  return { text, value: JSON.parse(text) as unknown };
}

export class RwiniPluginAdapter implements SourceAdapter {
  readonly kinds = ["rwiniPlugin"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const [sectionDatabase, keyDatabase, valueDatabase] = await Promise.all([
      readDatabase(definition.path, DATABASE_FILES.sections),
      readDatabase(definition.path, DATABASE_FILES.keys),
      readDatabase(definition.path, DATABASE_FILES.values),
    ]);
    const facts: FactRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = [];
    const ignored: IgnoredRecord[] = [];
    let observed = 0;
    const acceptedDeclarations = new Set<string>();

    const accept = (
      candidate: { readonly fact: FactRecord; readonly evidence: EvidenceRecord },
      locator: string,
    ): void => {
      const declaration = `${candidate.fact.specId}\0${candidate.evidence.claim}\0${candidate.evidence.excerptHash}`;
      if (acceptedDeclarations.has(declaration)) {
        ignored.push({ sourceId: definition.sourceId, locator, reason: "duplicate" });
        return;
      }
      acceptedDeclarations.add(declaration);
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    };
    const rejectUnsafe = (locator: string, excerpt: string): boolean => {
      const unsafeReason = classifyUnsafeContent(excerpt);
      if (unsafeReason === undefined) return false;
      rejections.push(rejection(definition.sourceId, locator, unsafeReason, excerpt));
      return true;
    };

    const sections = object(sectionDatabase.value);
    const sectionPatterns = sectionPatternLookup(sections);
    if (sections === undefined) {
      observed += 1;
      rejections.push(
        rejection(definition.sourceId, "$:dataBaseSection.json", "unsupportedShape", sectionDatabase.text),
      );
    } else {
      for (const [alias, rawPattern] of Object.entries(sections)) {
        observed += 1;
        const locator = pointer(alias);
        const excerpt = JSON.stringify([alias, rawPattern]);
        if (rejectUnsafe(locator, excerpt)) continue;
        const pattern = string(rawPattern);
        if (alias.trim().length === 0 || pattern === undefined || pattern.trim().length === 0) {
          rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", excerpt));
          continue;
        }
        accept(
          createSectionCandidate({
            definition,
            alias,
            pattern,
            excerpt,
            locator: {
              logicalPath: `sources/${DATABASE_FILES.sections}`,
              startByte: 0,
              endByte: Buffer.byteLength(sectionDatabase.text, "utf8"),
              jsonPointer: locator,
            },
          }),
          locator,
        );
      }
    }

    const sectionKeys = object(keyDatabase.value);
    if (sectionKeys === undefined) {
      observed += 1;
      rejections.push(rejection(definition.sourceId, "$:dataBaseKey.json", "unsupportedShape", keyDatabase.text));
    } else {
      for (const [sectionName, rawEntries] of Object.entries(sectionKeys)) {
        const entries = object(rawEntries);
        if (entries === undefined) {
          observed += 1;
          rejections.push(
            rejection(definition.sourceId, pointer(sectionName), "unsupportedShape", JSON.stringify(rawEntries)),
          );
          continue;
        }
        for (const [key, rawTuple] of Object.entries(entries)) {
          observed += 1;
          const locator = pointer(sectionName, key);
          const excerpt = JSON.stringify([key, rawTuple]);
          if (rejectUnsafe(locator, excerpt)) continue;
          if (key.trim().length === 0 || !Array.isArray(rawTuple)) {
            rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", excerpt));
            continue;
          }
          const tupleSection = string(rawTuple[1])?.trim() || sectionName;
          const valueType = string(rawTuple[0]);
          const translation = string(rawTuple[2]);
          const description = string(rawTuple[3])?.trim() || `来源未提供 ${key} 的语义说明`;
          const patterns = resolveSectionPatterns(tupleSection, sectionPatterns);
          if (patterns.length === 0) {
            rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", excerpt));
            continue;
          }
          const structuredCategory = structuredSyntaxCategory(key);
          if (structuredCategory !== undefined) {
            accept(createStructuredCandidate({
              definition,
              kind: "syntax",
              category: structuredCategory,
              identifier: key,
              ...(translation === undefined ? {} : { translation }),
              description,
              ...(valueType === undefined ? {} : { valueType }),
              constraints: patterns.map((pattern) => `来源登记分区：[${pattern}]`),
              excerpt,
              locator: {
                logicalPath: `sources/${DATABASE_FILES.keys}`,
                startByte: 0,
                endByte: Buffer.byteLength(keyDatabase.text, "utf8"),
                jsonPointer: locator,
              },
              phase: "parse",
            }), locator);
            continue;
          }
          observed += patterns.length - 1;
          for (const pattern of patterns) {
            accept(createCandidate({
              definition,
              section: pattern,
              key,
              ...(translation === undefined ? {} : { translation }),
              description,
              ...(valueType === undefined ? {} : { valueType }),
              sectionPatterns: [pattern],
              excerpt,
              locator: {
                logicalPath: `sources/${DATABASE_FILES.keys}`,
                startByte: 0,
                endByte: Buffer.byteLength(keyDatabase.text, "utf8"),
                jsonPointer: locator,
              },
            }), locator);
          }
        }
      }
    }

    const valueCategories = object(valueDatabase.value);
    if (valueCategories === undefined) {
      observed += 1;
      rejections.push(
        rejection(definition.sourceId, "$:dataBaseValue.json", "unsupportedShape", valueDatabase.text),
      );
    } else {
      for (const [category, rawEntries] of Object.entries(valueCategories)) {
        const entries = object(rawEntries);
        if (entries === undefined) {
          observed += 1;
          rejections.push(
            rejection(definition.sourceId, pointer(category), "unsupportedShape", JSON.stringify(rawEntries)),
          );
          continue;
        }
        for (const [identifier, rawTuple] of Object.entries(entries)) {
          observed += 1;
          const locator = pointer(category, identifier);
          const excerpt = JSON.stringify([identifier, rawTuple]);
          if (rejectUnsafe(locator, excerpt)) continue;
          if (identifier.trim().length === 0 || !Array.isArray(rawTuple)) {
            rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", excerpt));
            continue;
          }
          const valueType = string(rawTuple[0]);
          const translation = string(rawTuple[1]);
          const description = string(rawTuple[2]);
          accept(
            createBuiltinCandidate({
              definition,
              category,
              identifier,
              ...(translation === undefined ? {} : { translation }),
              ...(description === undefined ? {} : { description }),
              ...(valueType === undefined ? {} : { valueType }),
              constraints: parameterConstraints(rawTuple[3]),
              excerpt,
              locator: {
                logicalPath: `sources/${DATABASE_FILES.values}`,
                startByte: 0,
                endByte: Buffer.byteLength(valueDatabase.text, "utf8"),
                jsonPointer: locator,
              },
            }),
            locator,
          );
        }
      }
    }

    const source = await createSourceRecord(definition, contentHash, {
      sectionCount: sections === undefined ? 0 : Object.keys(sections).length,
      propertyCount: nestedEntryCount(sectionKeys),
      builtinCount: nestedEntryCount(valueCategories),
      files: Object.values(DATABASE_FILES),
    } satisfies Readonly<Record<string, JsonValue>>);
    const result: AdapterResult = {
      source,
      facts,
      evidence,
      rejections,
      ignored,
      accounting: accounting(observed, facts.length, rejections.length, ignored.length),
    };
    assertAccounting(result);
    return result;
  }
}
