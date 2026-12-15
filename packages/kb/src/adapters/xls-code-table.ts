import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { EvidenceRecord, FactRecord } from "@rwmod/schema";
import {
  createBuiltinCandidate,
  createCandidate,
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
import type { XlsRowRecord, XlsWorkerRequest, XlsWorkerResponse } from "../xls-protocol.js";

const MAX_XLS_BYTES = 64 * 1024 * 1024;
const MAX_XLS_CELLS = 250_000;
const MAX_XLS_ROWS = 100_000;
const XLS_TIMEOUT_MS = 20_000;
const CODE_PATTERN = /^[@A-Za-z][A-Za-z0-9_.{}\[\]#-]*$/u;

interface PropertyColumns {
  readonly code: number;
  readonly translation?: number;
  readonly description?: number;
  readonly example?: number;
  readonly valueType?: number;
}

interface EmbeddedContext {
  readonly kind: "builtin" | "syntax" | "value";
  readonly category: string;
}

interface BuiltinHeading {
  readonly label: string;
  readonly row: number;
}

function runWorker(request: XlsWorkerRequest): Promise<XlsWorkerResponse> {
  return new Promise((resolve, rejectPromise) => {
    const worker = new Worker(new URL("../../dist/xls-worker.js", import.meta.url), {
      workerData: request,
      resourceLimits: {
        maxOldGenerationSizeMb: 192,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4,
      },
    });
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      rejectPromise(new Error(`XLS 解析超过 ${XLS_TIMEOUT_MS}ms，已终止隔离 Worker`));
    }, XLS_TIMEOUT_MS);
    worker.once("message", (message: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(message as XlsWorkerResponse);
    });
    worker.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectPromise(error);
    });
    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectPromise(new Error(`XLS 隔离 Worker 异常退出，退出码 ${code}`));
    });
  });
}

function rowText(row: XlsRowRecord): string {
  return row.cells.map((cell) => cell.value).filter(Boolean).join(" | ");
}

const KNOWN_SECTION_BASES = [
  "global_resource",
  "vanillaDexUnit",
  "vanillaUnit",
  "placementRule",
  "hiddenAction",
  "attachment",
  "projectile",
  "animation",
  "canBuild",
  "graphics",
  "movement",
  "template",
  "comment",
  "resource",
  "turret",
  "effect",
  "action",
  "attack",
  "decal",
  "core",
  "music",
  "mod",
  "leg",
  "arm",
  "ai",
] as const;

function knownSection(value: string): boolean {
  const normalized = value.normalize("NFKC").trim().toLocaleLowerCase("en");
  return KNOWN_SECTION_BASES.some((base) => {
    const candidate = base.toLocaleLowerCase("en");
    return normalized === candidate || normalized.startsWith(`${candidate}_`);
  });
}

function sectionsFromRow(row: XlsRowRecord): readonly string[] | undefined {
  for (const cell of row.cells) {
    if (!/^\s*\[/u.test(cell.value)) continue;
    const sections = [...cell.value.matchAll(/\[([^\]]+)\]/gu)]
      .map((match) => match[1]?.trim())
      .filter((value): value is string => value !== undefined && knownSection(value));
    if (sections.length > 0) return [...new Set(sections)];
  }
  return undefined;
}

function sectionHasBase(sections: readonly string[], base: string): boolean {
  const expected = base.toLocaleLowerCase("en");
  return sections.some((section) => {
    const normalized = section.normalize("NFKC").trim().toLocaleLowerCase("en");
    return normalized === expected || normalized.startsWith(`${expected}_`);
  });
}

function embeddedContextFromRow(row: XlsRowRecord): EmbeddedContext | undefined {
  const text = rowText(row).normalize("NFKC");
  if (/刷兵|spawn units line/iu.test(text)) return { kind: "syntax", category: "spawn-unit-parameter" };
  if (/刷弹|spawn projectiles line/iu.test(text)) {
    return { kind: "syntax", category: "spawn-projectile-parameter" };
  }
  if (/logic\s*boolean/iu.test(text)) return { kind: "builtin", category: "logic-operator" };
  if (text.includes("单位位置和移动")) return { kind: "builtin", category: "logic-unit-position" };
  if (text.includes("单位统计")) return { kind: "builtin", category: "logic-unit-stat" };
  if (/^\s*杂项\s*$/u.test(text)) return { kind: "builtin", category: "logic-unit-misc" };
  if (text.includes("单位引用")) return { kind: "builtin", category: "logic-unit-reference" };
  if (text.includes("标记功能")) return { kind: "builtin", category: "logic-marker-function" };
  if (text.includes("全局功能")) return { kind: "builtin", category: "logic-global-function" };
  if (/价格\s*\/\s*资源|prices\s*\/\s*resources/iu.test(text)) {
    return { kind: "builtin", category: "price-resource" };
  }
  if (text.includes("特殊参数")) return { kind: "syntax", category: "special-unit-parameter" };
  if (/^\s*特殊单位\s*$/u.test(text)) return { kind: "builtin", category: "special-unit" };
  return undefined;
}

function embeddedIdentifier(raw: string): string | undefined {
  const identifier = raw.replace(/[:=]\s*$/u, "").normalize("NFKC").trim();
  if (identifier.length === 0 || identifier.length > 256 || /\p{Script=Han}/u.test(identifier)) return undefined;
  return /^[\x20-\x7e]+$/u.test(identifier) ? identifier : undefined;
}

function propertyColumns(rows: readonly XlsRowRecord[]): PropertyColumns | undefined {
  for (const row of rows) {
    const labels = new Map(row.cells.map((cell) => [cell.value.trim(), cell.column]));
    const code = labels.get("代码");
    if (code !== undefined && (labels.has("描述") || labels.has("代码翻译"))) {
      const translation = labels.get("代码翻译");
      const description = labels.get("描述");
      const example = labels.get("例子");
      const valueType = labels.get("值类型");
      return {
        code,
        ...(translation === undefined ? {} : { translation }),
        ...(description === undefined ? {} : { description }),
        ...(example === undefined ? {} : { example }),
        ...(valueType === undefined ? {} : { valueType }),
      };
    }
  }
  return undefined;
}

function valueAt(row: XlsRowRecord, column: number | undefined): string | undefined {
  if (column === undefined) return undefined;
  const value = row.cells.find((cell) => cell.column === column)?.value.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function codeTokens(value: string): readonly string[] {
  return value
    .split(/\r\n|\n|\r/u)
    .map((item) => item.trim())
    .filter((item) => CODE_PATTERN.test(item));
}

function headingText(value: string): string | undefined {
  const text = value.replace(/\r\n|\n|\r/gu, " ").trim().replace(/\s+/gu, " ");
  if (text.length === 0 || text.length > 80 || !/\p{Script=Han}/u.test(text)) return undefined;
  return text.replace(/[：:]$/u, "");
}

function updateBuiltinHeadings(
  row: XlsRowRecord,
  headings: Map<number, BuiltinHeading>,
): void {
  const codeColumns = row.cells
    .filter((cell) => codeTokens(cell.value).length > 0)
    .map((cell) => cell.column);
  for (const cell of row.cells) {
    const label = headingText(cell.value);
    if (label === undefined || codeColumns.some((column) => Math.abs(column - cell.column) <= 2)) continue;
    const previous = headings.get(cell.column);
    const nested =
      previous !== undefined &&
      row.row - previous.row <= 3 &&
      previous.label.length <= 24 &&
      label.length <= 12;
    headings.set(cell.column, {
      label: nested ? `${previous.label}/${label}` : label,
      row: row.row,
    });
  }
}

function builtinCategory(
  column: number,
  row: number,
  headings: ReadonlyMap<number, BuiltinHeading>,
): string | undefined {
  const candidates = [...headings.entries()]
    .filter(([headingColumn, heading]) => heading.row < row && Math.abs(headingColumn - column) <= 4)
    .sort(([leftColumn, left], [rightColumn, right]) => {
      const exact = Number(rightColumn === column) - Number(leftColumn === column);
      if (exact !== 0) return exact;
      const recency = right.row - left.row;
      if (recency !== 0) return recency;
      return Math.abs(leftColumn - column) - Math.abs(rightColumn - column);
    });
  return candidates[0]?.[1].label;
}

function translationsFor(row: XlsRowRecord, codeColumn: number, count: number): readonly (string | undefined)[] {
  const candidate = row.cells
    .filter(
      (cell) =>
        cell.column !== codeColumn &&
        Math.abs(cell.column - codeColumn) <= 3 &&
        /\p{Script=Han}/u.test(cell.value),
    )
    .sort((left, right) => Math.abs(left.column - codeColumn) - Math.abs(right.column - codeColumn))[0];
  if (candidate === undefined) return Array.from({ length: count }, () => undefined);
  const values = candidate.value.split(/\r\n|\n|\r/u).map((item) => item.trim());
  if (values.length !== count) {
    return count === 1 ? [candidate.value.trim()] : Array.from({ length: count }, () => undefined);
  }
  return values;
}

function builtinCandidates(
  definition: SourceDefinition,
  sheetName: string,
  row: XlsRowRecord,
  headings: ReadonlyMap<number, BuiltinHeading>,
): readonly { readonly fact: FactRecord; readonly evidence: EvidenceRecord }[] {
  const output: { fact: FactRecord; evidence: EvidenceRecord }[] = [];
  const seen = new Set<string>();
  for (const cell of row.cells) {
    const identifiers = codeTokens(cell.value);
    if (identifiers.length === 0) continue;
    const category = builtinCategory(cell.column, row.row, headings);
    if (category === undefined) continue;
    const translations = translationsFor(row, cell.column, identifiers.length);
    identifiers.forEach((identifier, index) => {
      const identity = `${category}\0${identifier}`;
      if (seen.has(identity)) return;
      seen.add(identity);
      const translation = translations[index];
      output.push(
        createBuiltinCandidate({
          definition,
          category,
          identifier,
          ...(translation === undefined || translation.length === 0 ? {} : { translation }),
          excerpt: rowText(row),
          locator: { sheet: sheetName, row: row.row },
        }),
      );
    });
  }
  return output;
}

export class IsolatedXlsAdapter implements SourceAdapter {
  readonly kinds = ["xls"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const info = await stat(definition.path);
    if (info.size > MAX_XLS_BYTES) {
      const source = await createSourceRecord(definition, contentHash, {
        workerIsolation: true,
        knowledgeCorpusOnly: true,
        rwmodLanguageInput: false,
        projectSourceInput: false,
      });
      const item = rejection(
        definition.sourceId,
        "workbook",
        "oversized",
        `工作簿大小 ${info.size} 超过 ${MAX_XLS_BYTES}`,
      );
      const result: AdapterResult = {
        source,
        facts: [],
        evidence: [],
        rejections: [item],
        ignored: [],
        accounting: accounting(1, 0, 1, 0),
      };
      assertAccounting(result);
      return result;
    }

    const workerResult = await runWorker({
      path: definition.path,
      maxCells: MAX_XLS_CELLS,
      maxRows: MAX_XLS_ROWS,
    });
    const facts: FactRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = workerResult.rejections.map((item) =>
      rejection(definition.sourceId, item.locator, item.reason, item.excerpt),
    );
    const ignored: IgnoredRecord[] = [];
    let observed = workerResult.rejections.length;
    let acceptedProperties = 0;
    let acceptedBuiltins = 0;
    let acceptedStructured = 0;

    for (const sheet of workerResult.sheets) {
      let sections: readonly string[] = ["unknown"];
      let embeddedContext: EmbeddedContext | undefined;
      const columns = propertyColumns(sheet.rows);
      const builtinHeadings = new Map<number, BuiltinHeading>();
      for (const row of sheet.rows) {
        const locator = `${sheet.name}!${row.row}`;
        const text = rowText(row);
        if (row.cells.length === 0 || text.trim().length === 0) {
          observed += 1;
          ignored.push({ sourceId: definition.sourceId, locator, reason: "empty" });
          continue;
        }
        const unsafeCell = row.cells.find((cell) => cell.formula !== undefined || cell.hyperlink !== undefined);
        if (unsafeCell?.formula !== undefined) {
          observed += 1;
          rejections.push(rejection(definition.sourceId, locator, "formula", `=${unsafeCell.formula}`));
          continue;
        }
        if (unsafeCell?.hyperlink !== undefined) {
          observed += 1;
          rejections.push(rejection(definition.sourceId, locator, "externalLink", unsafeCell.hyperlink));
          continue;
        }
        const unsafeReason = classifyUnsafeContent(text);
        if (unsafeReason !== undefined) {
          observed += 1;
          rejections.push(rejection(definition.sourceId, locator, unsafeReason, text));
          continue;
        }
        if (columns === undefined) {
          updateBuiltinHeadings(row, builtinHeadings);
          const candidates = builtinCandidates(definition, sheet.name, row, builtinHeadings);
          if (candidates.length === 0) {
            observed += 1;
            ignored.push({ sourceId: definition.sourceId, locator, reason: "narrative" });
            continue;
          }
          observed += candidates.length;
          acceptedBuiltins += candidates.length;
          for (const candidate of candidates) {
            facts.push(candidate.fact);
            evidence.push(candidate.evidence);
          }
          continue;
        }
        const rawCode = valueAt(row, columns.code);
        const propertyCode = rawCode?.replace(/[:=]\s*$/u, "").normalize("NFKC").trim();
        const propertyIdentifier = propertyCode !== undefined && CODE_PATTERN.test(propertyCode);
        const sectionHeadingCode = propertyCode?.toLocaleLowerCase("en") === "ai";
        const nextSections = rawCode !== undefined && (!propertyIdentifier || rawCode === "代码" || sectionHeadingCode)
          ? sectionsFromRow(row)
          : undefined;
        if (nextSections !== undefined) {
          observed += 1;
          sections = nextSections;
          embeddedContext = undefined;
          ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
          continue;
        }

        const nextEmbeddedContext = !propertyIdentifier || rawCode === "代码"
          ? embeddedContextFromRow(row)
          : undefined;
        if (nextEmbeddedContext !== undefined) {
          observed += 1;
          embeddedContext = nextEmbeddedContext;
          ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
          continue;
        }
        if (rawCode === undefined || rawCode === "代码" || rawCode.startsWith("#")) {
          observed += 1;
          ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
          continue;
        }
        const description = valueAt(row, columns.description);
        if (description === undefined) {
          observed += 1;
          rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", text));
          continue;
        }
        const translation = valueAt(row, columns.translation);
        const example = valueAt(row, columns.example);
        const valueType = valueAt(row, columns.valueType);
        const common = {
          definition,
          ...(translation === undefined ? {} : { translation }),
          description,
          ...(valueType === undefined ? {} : { valueType }),
          ...(example === undefined ? {} : { correctExamples: [example] }),
          excerpt: text,
          locator: { sheet: sheet.name, row: row.row },
        };

        const inTemplate = sectionHasBase(sections, "template");
        const inComment = sectionHasBase(sections, "comment");
        const normalizedRawCode = rawCode.replace(/[:=]\s*$/u, "").normalize("NFKC").trim();
        if (inComment && normalizedRawCode === "补充一些杂项") {
          observed += 1;
          ignored.push({ sourceId: definition.sourceId, locator, reason: "heading" });
          continue;
        }
        const activeEmbeddedContext =
          embeddedContext?.category === "spawn-unit-parameter" && normalizedRawCode === "spawnUnits"
            ? undefined
            : embeddedContext;
        const directSyntaxCategory = structuredSyntaxCategory(normalizedRawCode);
        const rowContext = directSyntaxCategory !== undefined
          ? { kind: "syntax", category: directSyntaxCategory } as const
          : inTemplate
          ? normalizedRawCode === "IGNORE"
            ? { kind: "builtin", category: "special-value" } as const
            : {
                kind: "syntax",
                category: structuredSyntaxCategory(normalizedRawCode) ?? "template-expression",
              } as const
          : inComment && normalizedRawCode.startsWith("游戏默认声音列表")
            ? { kind: "value", category: "built-in-sound-set" } as const
            : activeEmbeddedContext;

        if (rowContext?.kind === "builtin") {
          const code = embeddedIdentifier(rawCode);
          if (code === undefined) {
            observed += 1;
            rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", text));
            continue;
          }
          const candidate = createBuiltinCandidate({
            ...common,
            category: rowContext.category,
            identifier: code,
          });
          observed += 1;
          acceptedBuiltins += 1;
          facts.push(candidate.fact);
          evidence.push(candidate.evidence);
          continue;
        }

        if (rowContext?.kind === "syntax" || rowContext?.kind === "value") {
          const code = inComment && rowContext.kind === "value"
            ? "built-in-sounds"
            : inTemplate
              ? normalizedRawCode
              : embeddedIdentifier(rawCode);
          if (code === undefined) {
            observed += 1;
            rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", text));
            continue;
          }
          const candidate = createStructuredCandidate({
            ...common,
            kind: rowContext.kind,
            category: rowContext.category,
            identifier: code,
            ...(inComment && rowContext.kind === "value" ? { translation: normalizedRawCode } : {}),
            phase: "parse",
          });
          observed += 1;
          acceptedStructured += 1;
          facts.push(candidate.fact);
          evidence.push(candidate.evidence);
          continue;
        }

        if (!propertyIdentifier || propertyCode === undefined) {
          observed += 1;
          rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", text));
          continue;
        }
        const candidates = sections.map((section) => createCandidate({
          ...common,
          section,
          key: propertyCode,
        }));
        observed += candidates.length;
        acceptedProperties += candidates.length;
        for (const candidate of candidates) {
          facts.push(candidate.fact);
          evidence.push(candidate.evidence);
        }
      }
    }

    const source = await createSourceRecord(definition, contentHash, {
      workerIsolation: true,
      sheetCount: workerResult.sheets.length,
      maxCells: MAX_XLS_CELLS,
      formulaEvaluation: false,
      knowledgeCorpusOnly: true,
      rwmodLanguageInput: false,
      projectSourceInput: false,
      acceptedProperties,
      acceptedBuiltins,
      acceptedStructured,
    });
    const result: AdapterResult = {
      source,
      facts,
      evidence,
      rejections,
      ignored,
      accounting: accounting(
        observed,
        facts.length,
        rejections.length,
        ignored.length,
      ),
    };
    assertAccounting(result);
    return result;
  }
}
