import { lstat, opendir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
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

interface JsonTable {
  readonly name: string;
  readonly data: readonly unknown[];
  readonly text: string;
  readonly logicalPath: string;
}

interface SectionDefinition {
  readonly code: string;
  readonly translation: string;
  readonly pattern: string;
  readonly available: boolean;
  readonly visible: boolean;
}

const REQUIRED_TABLES = ["code", "chain_inspection", "section", "value_type", "game_version"] as const;
const EXCLUDED_DIRECTORIES = new Set([".git", ".codegraph", "node_modules"]);
const ASSISTANT_LOOKUP_SECTIONS = new Set(["vanillaunit", "vanilladexunit"]);
const SECTION_ALIASES: Readonly<Record<string, string>> = {
  global: "global_resource",
  looginboolean: "logicBoolean",
};

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function boolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLocaleLowerCase("en") === "true") return true;
    if (value.toLocaleLowerCase("en") === "false") return false;
  }
  return fallback;
}

function portablePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function manifestTablePath(root: string, value: unknown, table: string): string {
  const declared = string(value)?.trim();
  if (declared === undefined || declared.length === 0) {
    throw new Error(`铁锈助手清单缺少 ${table} 表路径`);
  }
  if (/^[A-Za-z]:[\\/]/u.test(declared) || declared.startsWith("\\\\")) {
    throw new Error(`铁锈助手清单的 ${table} 表使用绝对路径`);
  }
  const logicalPath = declared.replace(/^[\\/]+/u, "");
  const absolutePath = resolve(root, logicalPath);
  if (!pathInside(root, absolutePath)) throw new Error(`铁锈助手清单的 ${table} 表路径越界`);
  return absolutePath;
}

async function readTable(root: string, path: string): Promise<JsonTable> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`铁锈助手表不是普通文件：${path}`);
  const text = await readFile(path, "utf8");
  const container = record(JSON.parse(text) as unknown);
  const name = string(container?.["name"]);
  const data = container?.["data"];
  if (name === undefined || !Array.isArray(data)) throw new Error(`铁锈助手表结构无效：${path}`);
  return { name, data, text, logicalPath: portablePath(relative(root, path)) };
}

async function listFiles(root: string): Promise<readonly string[]> {
  const output: string[] = [];
  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    const entries = [];
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`铁锈助手来源内不能包含符号链接：${path}`);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name.toLocaleLowerCase("en"))) await walk(path);
      } else if (entry.isFile()) {
        output.push(portablePath(relative(root, path)));
      }
    }
  }
  await walk(root);
  return output;
}

function jsonPointer(index: number): string {
  return `/data/${index}`;
}

function sectionCode(value: string): string {
  const trimmed = value.trim();
  return SECTION_ALIASES[trimmed.toLocaleLowerCase("en")] ?? trimmed;
}

function sectionPattern(code: string, needName: boolean): string {
  return needName ? `${code}_*` : code;
}

function constraints(values: readonly (readonly [string, unknown])[]): readonly string[] {
  return values.flatMap(([label, raw]) => {
    if (typeof raw === "string" && raw.trim().length > 0) return [`${label}：${raw.trim()}`];
    if (typeof raw === "number" || typeof raw === "boolean") return [`${label}：${String(raw)}`];
    return [];
  });
}

function demoExamples(value: unknown): readonly string[] {
  const demo = string(value)?.trim();
  return demo === undefined || demo.length === 0 ? [] : [demo.slice(0, 16_384)];
}

function versionLabel(number: number, versions: ReadonlyMap<number, string>): string {
  const name = versions.get(number);
  return name === undefined ? String(number) : `${number}（${name}）`;
}

function sourceSectionConstraint(section: SectionDefinition): string {
  return `来源登记分区：${section.available ? `[${section.pattern}]` : `铁锈助手内部分类 ${section.code}`}`;
}

function writePolicyConstraints(item: Readonly<Record<string, unknown>>, description: string): readonly string[] {
  const policy = string(item["writePolicy"])?.trim().toLocaleLowerCase("en");
  if (policy === "forbidden" || /实际不应使用[。.!]?$/u.test(description)) {
    return [`禁止写入：${description}`];
  }
  return [];
}

export class RustAssistantTablesAdapter implements SourceAdapter {
  readonly kinds = ["rustAssistantTables", "rwmodCodeTable"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const manifestPath = join(definition.path, "DataBaseManifest.json");
    const manifestText = await readFile(manifestPath, "utf8");
    const manifest = record(JSON.parse(manifestText) as unknown);
    const tableDeclarations = record(manifest?.["tables"]);
    if (manifest === undefined || tableDeclarations === undefined) {
      throw new Error("铁锈助手 DataBaseManifest.json 结构无效");
    }

    const tablePaths = Object.fromEntries(
      REQUIRED_TABLES.map((name) => [name, manifestTablePath(definition.path, tableDeclarations[name], name)]),
    ) as Readonly<Record<(typeof REQUIRED_TABLES)[number], string>>;
    const [codeTable, chainTable, sectionTable, valueTypeTable, versionTable] = await Promise.all([
      readTable(definition.path, tablePaths.code),
      readTable(definition.path, tablePaths.chain_inspection),
      readTable(definition.path, tablePaths.section),
      readTable(definition.path, tablePaths.value_type),
      readTable(definition.path, tablePaths.game_version),
    ]);

    const facts: FactRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = [];
    const ignored: IgnoredRecord[] = [];
    const accept = (candidate: { readonly fact: FactRecord; readonly evidence: EvidenceRecord }): void => {
      facts.push(candidate.fact);
      evidence.push(candidate.evidence);
    };
    const rejectUnsafe = (locator: string, excerpt: string): boolean => {
      const reason = classifyUnsafeContent(excerpt);
      if (reason === undefined) return false;
      rejections.push(rejection(definition.sourceId, locator, reason, excerpt));
      return true;
    };

    const versionNames = new Map<number, string>();
    for (let index = 0; index < versionTable.data.length; index += 1) {
      const item = record(versionTable.data[index]);
      const versionName = string(item?.["versionName"])?.trim();
      const versionNumber = integer(item?.["versionNumber"]);
      const locator = jsonPointer(index);
      const excerpt = JSON.stringify(versionTable.data[index]);
      if (rejectUnsafe(`${versionTable.logicalPath}#${locator}`, excerpt)) continue;
      if (versionName === undefined || versionName.length === 0 || versionNumber === undefined) {
        rejections.push(rejection(definition.sourceId, `${versionTable.logicalPath}#${locator}`, "unsupportedShape", excerpt));
        continue;
      }
      versionNames.set(versionNumber, versionName);
      accept(createStructuredCandidate({
        definition,
        kind: "value",
        category: "assistant-game-version",
        identifier: versionName,
        description: `铁锈助手数据集用内部档位 ${versionNumber} 表示游戏版本 ${versionName}；该映射控制编辑器中的可见性和兼容提示，不等同于游戏引擎行为证明。`,
        valueType: "integer",
        constraints: [`铁锈助手内部版本档位：${versionNumber}`],
        excerpt,
        locator: { logicalPath: versionTable.logicalPath, jsonPointer: locator },
        phase: "parse",
      }));
    }

    const sectionDefinitions = new Map<string, SectionDefinition>();
    for (let index = 0; index < sectionTable.data.length; index += 1) {
      const item = record(sectionTable.data[index]);
      const code = string(item?.["code"])?.trim();
      const translation = string(item?.["translate"])?.trim();
      const locator = jsonPointer(index);
      const excerpt = JSON.stringify(sectionTable.data[index]);
      if (rejectUnsafe(`${sectionTable.logicalPath}#${locator}`, excerpt)) continue;
      if (code === undefined || code.length === 0 || translation === undefined || translation.length === 0) {
        rejections.push(rejection(definition.sourceId, `${sectionTable.logicalPath}#${locator}`, "missingIdentifier", excerpt));
        continue;
      }
      const declaredAvailable = boolean(item?.["isAvailable"], true);
      const available = declaredAvailable && !ASSISTANT_LOOKUP_SECTIONS.has(code.toLocaleLowerCase("en"));
      const visible = boolean(item?.["isVisible"], true);
      const pattern = sectionPattern(code, boolean(item?.["needName"], false));
      const definitionItem = { code, translation, pattern, available, visible };
      sectionDefinitions.set(code.toLocaleLowerCase("en"), definitionItem);
      if (available) {
        accept(createSectionCandidate({
          definition,
          alias: code,
          pattern,
          translation,
          description: pattern.endsWith("*")
            ? `铁锈助手将 [${pattern}] 登记为需要名称后缀的 ${translation} 分区。`
            : `铁锈助手将 [${pattern}] 登记为无需名称后缀的 ${translation} 分区。`,
          excerpt,
          locator: { logicalPath: sectionTable.logicalPath, jsonPointer: locator },
        }));
      } else {
        accept(createStructuredCandidate({
          definition,
          kind: "syntax",
          category: "assistant-section-category",
          identifier: code,
          translation,
          description: declaredAvailable
            ? `铁锈助手把 ${code}（${translation}）用作编辑器查表分类；其中条目是可引用的内置值，不能解释为可写入 INI 的游戏分区。`
            : `铁锈助手把 ${code}（${translation}）标记为不可直接使用的内部代码分类；它不能仅凭此记录解释为可写入 INI 的游戏分区。`,
          valueType: "sectionRef",
          constraints: [
            `编辑器可见：${visible ? "是" : "否"}`,
            `来源声明可用：${declaredAvailable ? "是" : "否"}`,
            "不可作为 RWMod 分区直接使用",
          ],
          excerpt,
          locator: { logicalPath: sectionTable.logicalPath, jsonPointer: locator },
          phase: "parse",
        }));
      }
    }

    for (let index = 0; index < codeTable.data.length; index += 1) {
      const item = record(codeTable.data[index]);
      const code = string(item?.["code"])?.trim();
      const translation = string(item?.["translate"])?.trim();
      const description = string(item?.["description"])?.trim();
      const type = string(item?.["type"])?.trim();
      const sectionList = string(item?.["section"]);
      const addVersion = integer(item?.["addVersion"]);
      const removeVersion = integer(item?.["removeVersion"]);
      const locator = jsonPointer(index);
      const excerpt = JSON.stringify(codeTable.data[index]);
      if (rejectUnsafe(`${codeTable.logicalPath}#${locator}`, excerpt)) continue;
      if (
        code === undefined || code.length === 0 || description === undefined || description.length === 0 ||
        type === undefined || type.length === 0 || sectionList === undefined
      ) {
        rejections.push(rejection(definition.sourceId, `${codeTable.logicalPath}#${locator}`, "missingIdentifier", excerpt));
        continue;
      }
      const versionConstraints = constraints([
        ["铁锈助手加入版本档位", addVersion === undefined ? undefined : versionLabel(addVersion, versionNames)],
        ["铁锈助手移除版本档位", removeVersion === undefined || removeVersion < 0 ? "未登记" : versionLabel(removeVersion, versionNames)],
      ]);
      const usageConstraints = writePolicyConstraints(item ?? {}, description);
      const sections = sectionList.split(",");
      const seenSections = new Set<string>();
      const resolvedSections: SectionDefinition[] = [];
      for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
        const rawSection = sections[sectionIndex]?.trim() ?? "";
        if (rawSection.length === 0) {
          ignored.push({
            sourceId: definition.sourceId,
            locator: `${codeTable.logicalPath}#${locator}/section/${sectionIndex}`,
            reason: "empty",
          });
          continue;
        }
        const normalizedSection = sectionCode(rawSection);
        const section = sectionDefinitions.get(normalizedSection.toLocaleLowerCase("en"));
        if (section === undefined) {
          rejections.push(rejection(
            definition.sourceId,
            `${codeTable.logicalPath}#${locator}/section/${sectionIndex}`,
            "unsupportedShape",
            `${code}:${rawSection}`,
          ));
          continue;
        }
        const sectionIdentity = section.code.toLocaleLowerCase("en");
        if (seenSections.has(sectionIdentity)) {
          ignored.push({
            sourceId: definition.sourceId,
            locator: `${codeTable.logicalPath}#${locator}/section/${sectionIndex}`,
            reason: "duplicate",
          });
          continue;
        }
        seenSections.add(sectionIdentity);
        resolvedSections.push(section);
      }

      const structuredCategory = structuredSyntaxCategory(code);
      if (structuredCategory !== undefined) {
        if (resolvedSections.length > 0) {
          accept(createStructuredCandidate({
            definition,
            kind: "syntax",
            category: structuredCategory,
            identifier: code,
            ...(translation === undefined ? {} : { translation }),
            description,
            valueType: type,
            constraints: [
              ...versionConstraints,
              ...usageConstraints,
              ...resolvedSections.map(sourceSectionConstraint),
            ],
            correctExamples: demoExamples(item?.["demo"]),
            excerpt,
            locator: { logicalPath: codeTable.logicalPath, jsonPointer: locator },
            phase: "parse",
          }));
        }
        continue;
      }

      for (const section of resolvedSections) {
        const virtual = !section.available || type.toLocaleLowerCase("en") === "internalunits";
        if (virtual) {
          accept(createBuiltinCandidate({
            definition,
            category: section.code,
            identifier: code,
            ...(translation === undefined ? {} : { translation }),
            description,
            valueType: type,
            constraints: [...versionConstraints, ...usageConstraints],
            correctExamples: demoExamples(item?.["demo"]),
            excerpt,
            locator: { logicalPath: codeTable.logicalPath, jsonPointer: locator },
          }));
        } else {
          accept(createCandidate({
            definition,
            section: section.pattern,
            key: code,
            ...(translation === undefined ? {} : { translation }),
            description,
            valueType: type,
            sectionPatterns: [section.pattern],
            constraints: [...versionConstraints, ...usageConstraints],
            correctExamples: demoExamples(item?.["demo"]),
            excerpt,
            locator: { logicalPath: codeTable.logicalPath, jsonPointer: locator },
          }));
        }
      }
    }

    for (let index = 0; index < valueTypeTable.data.length; index += 1) {
      const item = record(valueTypeTable.data[index]);
      const name = string(item?.["name"])?.trim();
      const type = string(item?.["type"])?.trim();
      const locator = jsonPointer(index);
      const excerpt = JSON.stringify(valueTypeTable.data[index]);
      if (rejectUnsafe(`${valueTypeTable.logicalPath}#${locator}`, excerpt)) continue;
      if (name === undefined || name.length === 0 || type === undefined || type.length === 0) {
        rejections.push(rejection(definition.sourceId, `${valueTypeTable.logicalPath}#${locator}`, "missingIdentifier", excerpt));
        continue;
      }
      const suppliedDescription = string(item?.["describe"])?.trim();
      const description = `${suppliedDescription === undefined || suppliedDescription.length === 0
        ? `${name}是铁锈助手登记的编辑器值类型。`
        : suppliedDescription} 该记录描述编辑器校验和补全契约，不代表游戏引擎的完整语法保证。`;
      accept(createStructuredCandidate({
        definition,
        kind: "syntax",
        category: "assistant-value-type",
        identifier: type,
        identity: `${type}@${name}`,
        translation: name,
        description,
        valueType: type,
        constraints: constraints([
          ["匹配规则", item?.["rule"]],
          ["插入符号", item?.["external"]],
          ["光标偏移", item?.["offset"]],
          ["补全列表", item?.["list"]],
          ["编辑器标签", item?.["tag"]],
        ]),
        excerpt,
        locator: { logicalPath: valueTypeTable.logicalPath, jsonPointer: locator },
        phase: "parse",
      }));
    }

    for (let index = 0; index < chainTable.data.length; index += 1) {
      const item = record(chainTable.data[index]);
      const id = string(item?.["id"])?.trim();
      const locator = jsonPointer(index);
      const excerpt = JSON.stringify(chainTable.data[index]);
      if (rejectUnsafe(`${chainTable.logicalPath}#${locator}`, excerpt)) continue;
      if (id === undefined || id.length === 0) {
        rejections.push(rejection(definition.sourceId, `${chainTable.logicalPath}#${locator}`, "missingIdentifier", excerpt));
        continue;
      }
      const key = string(item?.["key"])?.trim() ?? "";
      const value = string(item?.["value"])?.trim() ?? "";
      const type = string(item?.["type"])?.trim() ?? "";
      const list = string(item?.["list"])?.trim() ?? "";
      accept(createStructuredCandidate({
        definition,
        kind: "behavior",
        category: "assistant-chain-inspection",
        identifier: id,
        description: `铁锈助手在满足键“${key}”、值“${value}”或类型“${type}”所描述的编辑器条件时，联动检查或提示“${list}”；这是编辑器依赖规则，不是游戏运行时行为证明。`,
        valueType: "unknown",
        constraints: constraints([["键", key], ["值", value], ["类型", type], ["关联列表", list]]),
        excerpt,
        locator: { logicalPath: chainTable.logicalPath, jsonPointer: locator },
        phase: "parse",
      }));
    }

    const activeFiles = new Set([
      "DataBaseManifest.json",
      ...Object.values(tablePaths).map((path) => portablePath(relative(definition.path, path))),
    ]);
    const allFiles = await listFiles(definition.path);
    for (const file of allFiles) {
      if (activeFiles.has(file)) continue;
      ignored.push({ sourceId: definition.sourceId, locator: file, reason: "metadata" });
    }
    ignored.push({ sourceId: definition.sourceId, locator: "DataBaseManifest.json", reason: "metadata" });

    const tableCounts = {
      code: codeTable.data.length,
      chainInspection: chainTable.data.length,
      section: sectionTable.data.length,
      valueType: valueTypeTable.data.length,
      gameVersion: versionTable.data.length,
    };
    const source = await createSourceRecord(definition, contentHash, {
      manifest: {
        id: string(manifest["id"]) ?? "",
        name: string(manifest["name"]) ?? "",
        author: string(manifest["author"]) ?? "",
        versionName: string(manifest["versionName"]) ?? "",
        versionNumber: integer(manifest["versionNumber"]) ?? -1,
        minAppVersion: integer(manifest["minAppVersion"]) ?? -1,
      },
      tableNames: {
        code: codeTable.name,
        chainInspection: chainTable.name,
        section: sectionTable.name,
        valueType: valueTypeTable.name,
        gameVersion: versionTable.name,
      },
      tableCounts,
      rawTableRecordCount: Object.values(tableCounts).reduce((sum, count) => sum + count, 0),
      expandedFactCount: facts.length,
      activeFiles: [...activeFiles].sort((left, right) => left.localeCompare(right, "en")),
      ignoredFiles: allFiles.filter((file) => !activeFiles.has(file)),
      sectionAliases: SECTION_ALIASES,
    } satisfies Readonly<Record<string, JsonValue>>);
    const result: AdapterResult = {
      source,
      facts,
      evidence,
      rejections,
      ignored,
      accounting: accounting(facts.length + rejections.length + ignored.length, facts.length, rejections.length, ignored.length),
    };
    assertAccounting(result);
    return result;
  }
}
