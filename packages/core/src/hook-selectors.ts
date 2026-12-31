import { matchesGlob } from "node:path";
import { findProperties, type RwmodDocument, type PropertyNode, type ByteSpan } from "@rwmod/parser";
import { sha256, type HookRead, type HookTarget } from "@rwmod/schema";
import { isLoadableEntry, resolveEffective } from "./effective.js";
import { pathKey } from "./paths.js";
import { splitTopLevelAssignments } from "./value-list.js";
import type { ProjectIndex } from "./types.js";

export class HookError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export function blocked(message: string, details: Record<string, unknown> = {}): never {
  throw new HookError("RWMOD_HOOK_BLOCKED", message, { status: "blocked", ...details });
}
export const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
export const lower = (s: string) => s.toLocaleLowerCase("en");
const fileCache = new WeakMap<ProjectIndex, Map<string, ProjectIndex["configFiles"][number] | null>>();
const referenceCache = new WeakMap<ProjectIndex, Map<string, ProjectIndex["references"][number][]>>();
export function configFile(index: ProjectIndex, path: string) {
  let files = fileCache.get(index);
  if (!files) {
    files = new Map();
    for (const file of index.configFiles) {
      const key = pathKey(file.path);
      files.set(key, files.has(key) ? null : file);
    }
    fileCache.set(index, files);
  }
  const file = files.get(pathKey(path));
  if (file === null || (file && file.path !== path)) blocked("配置路径存在别名或大小写不符：" + path);
  return file;
}

export function fileReferences(index: ProjectIndex, path: string) {
  let refs = referenceCache.get(index);
  if (!refs) {
    refs = new Map();
    for (const r of index.references) {
      const consumer = r.consumerPath ?? r.path;
      const rows = refs.get(consumer) ?? [];
      rows.push(r);
      refs.set(consumer, rows);
    }
    referenceCache.set(index, refs);
  }
  return refs.get(path) ?? [];
}

type Collection = Extract<HookRead, { mode: "collection" }>;
const collectionCache = new WeakMap<ProjectIndex, Map<string, ProjectIndex["configFiles"]>>();
export function collectionFiles(index: ProjectIndex, pattern: string) {
  let cache = collectionCache.get(index);
  if (!cache) collectionCache.set(index, cache = new Map());
  const files = cache.get(pattern) ?? index.configFiles.filter(file => matchesGlob(file.path, pattern));
  cache.set(pattern, files);
  return files;
}

function globMatcher(pattern?: string) {
  const memo = new Map<string, boolean>();
  return (text = "") => {
    if (!pattern) return true;
    if (!memo.has(text)) memo.set(text, matchesGlob(text, pattern));
    return memo.get(text)!;
  };
}

export function collectionMatcher(s: Collection) {
  const sectionMatch = globMatcher(s.section), keyMatch = globMatcher(s.key);
  return (section?: string, key?: string) => sectionMatch(section) && keyMatch(key);
}
type Key = Extract<HookTarget, { ownership: "key" }> | Extract<HookRead, { mode: "raw" }>;
function property(doc: RwmodDocument, s: Key): PropertyNode | undefined {
  const sections = doc.nodes.filter((n) => n.kind === "section" && lower(n.name) === lower(s.section));
  const nodes = findProperties(doc, {
    section: s.section,
    key: s.key,
    ...(s.sectionOccurrence ? { sectionOccurrence: s.sectionOccurrence } : {}),
  });
  if ((sections.length > 1 && !s.sectionOccurrence) || (nodes.length > 1 && !s.occurrence))
    blocked("重复节或属性需要指定序号", { selector: s });
  return nodes[(s.occurrence ?? 1) - 1];
}
type Region = Extract<HookTarget, { ownership: "line" | "block" }> | Extract<HookRead, { mode: "line" | "block" }>;
function region(doc: RwmodDocument, s: Region) {
  const data = Buffer.from(doc.source);
  const rows = [...text(data).matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu)];
  let offset = 0;
  const lines = rows.map(([row], i) => {
    const start = offset + (i === 0 && doc.hasBom ? 3 : 0);
    offset += Buffer.byteLength(row);
    return { start, end: offset - (row.match(/(?:\r\n|\r|\n)$/u)?.[0].length ?? 0), next: offset, value: row.trim() };
  });
  function unique(anchor: string) {
    const hits = lines.map((l, i) => (l.value === anchor ? i : -1)).filter((i) => i >= 0);
    if (hits.length !== 1) blocked("锚点缺失或不唯一：" + anchor, { selector: s });
    return hits[0]!;
  }
  let range: ByteSpan;
  if ("start" in s) {
    const start = unique(s.start),
      end = unique(s.end);
    if (start >= end || ![s.start, s.end].every((v) => /^[#;]/u.test(v)))
      blocked("块边界必须为顺序正确的独立注释", { selector: s });
    range = { startByte: lines[start]!.next, endByte: lines[end]!.start };
  } else {
    const i = s.anchor ? unique(s.anchor) + (s.anchorOffset ?? 0) : s.line - 1;
    const j = i + (s.endLine ?? s.line) - s.line;
    if (!lines[i] || !lines[j] || j < i) blocked("行区间无效", { selector: s });
    range = { startByte: lines[i]!.start, endByte: lines[j]!.end };
  }
  if (
    doc.nodes.some(
      (n) =>
        n.kind === "property" &&
        [range.startByte, range.endByte].some((p) => p > n.contentRange.startByte && p < n.contentRange.endByte),
    )
  ) {
    blocked("区间不能截断多行属性", { selector: s });
  }
  const value = text(data.subarray(range.startByte, range.endByte));
  if ("mode" in s && s.mode === "line" && s.expectedHash && s.expectedHash !== sha256(value))
    blocked("读取行摘要已变化", { selector: s });
  return { value, range };
}

export type TargetValue = { value: string | null; range?: ByteSpan };
export function readTarget(index: ProjectIndex, s: HookTarget): TargetValue {
  const doc = configFile(index, s.path)?.document;
  if (!doc) return { value: null };
  if (s.ownership === "file") return { value: text(doc.source), range: { startByte: 0, endByte: doc.source.length } };
  if (s.ownership !== "key") return region(doc, s);
  const node = property(doc, s);
  return node
    ? { value: text(doc.source.slice(node.valueRange.startByte, node.valueRange.endByte)), range: node.valueRange }
    : { value: null };
}

function decode(value: string, s: Extract<HookRead, { decode?: unknown }>) {
  const d = s.decode;
  if (!d) return value;
  let v = value.trim();
  if (/\$\{|%\{/u.test(v)) blocked("输入宏未解析", { selector: s, actual: value });
  if (d.resource) {
    const hits = splitTopLevelAssignments(v)
      .map((term) => term.trim().split(/\s*[:=]\s*/u))
      .filter((parts) => parts[0] === d.resource);
    if (hits.length !== 1 || hits[0]!.length !== 2)
      blocked("资源缺失或不能唯一提取：" + d.resource, { selector: s, actual: value });
    v = hits[0]![1]!;
  }
  if (d.type === "list")
    return splitTopLevelAssignments(v)
      .map((item) => item.trim())
      .filter(Boolean);
  if (d.type === "text") return v;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(v) || !Number.isFinite(Number(v)))
    blocked("无法解析有限数值：" + v, { selector: s });
  return Number(v);
}

export type CollectionStats = { paths: number; loadable: number; skippedTemplates: number; matches: number; consumers?: number; reason?: string };
function sectionRows(index: ProjectIndex, s: Collection) {
  const value = [];
  const matches = globMatcher(s.section);
  const files = collectionFiles(index, s.path);
  const loadable = files.filter(isLoadableEntry).length;
  for (const file of files) {
    if (s.targetKind) {
      for (const r of fileReferences(index, file.path))
        if (r.effective !== false && r.targetKind === s.targetKind && matches(r.section)) {
          value.push({ path: file.path, section: r.section, key: r.propertyKey, value: r.target, ids: r.resolvedSymbolIds });
        }
    } else if (s.effective) {
      const effective = resolveEffective(index, file.path);
      if (effective.loadable || s.includeTemplates)
        for (const p of effective.properties) if (matches(p.section)) value.push({ path: file.path, ...p });
    } else
      for (const n of file.document.nodes)
        if (n.kind === "property" && matches(n.section)) {
          value.push({ path: file.path, section: n.section, key: n.key, value: n.value, line: n.line });
        }
  }
  const skippedTemplates = s.effective && !s.includeTemplates && !s.targetKind ? files.length - loadable : 0;
  return { files, loadable, skippedTemplates, value };
}

const sections = new WeakMap<ProjectIndex, Map<string, ReturnType<typeof sectionRows>>>();
const projections = new WeakMap<ProjectIndex, Map<string, ReturnType<typeof projectInput>>>();
export function selectorKey(s: HookRead) {
  const { as: _, ...selector } = s;
  return JSON.stringify(selector);
}

export function selectInput(index: ProjectIndex, s: HookRead, data: Map<string, unknown>, stats?: Record<string, CollectionStats>) {
  if (s.mode === "data") return { value: data.get(s.path) };
  let cache = projections.get(index);
  if (!cache) projections.set(index, cache = new Map());
  const key = selectorKey(s);
  const projection = cache.get(key) ?? projectInput(index, s);
  cache.set(key, projection);
  if ("summary" in projection && projection.summary) {
    if (stats) stats[s.as] = projection.summary;
    return { value: projection.value };
  }
  return projection;
}

function projectInput(index: ProjectIndex, s: Exclude<HookRead, { mode: "data" }>) {
  if (s.mode === "collection") {
    let cache = sections.get(index);
    if (!cache) sections.set(index, cache = new Map());
    const prefix = JSON.stringify([s.path, s.section, s.targetKind, s.effective, s.includeTemplates]);
    const rows = cache.get(prefix) ?? sectionRows(index, s);
    cache.set(prefix, rows);
    const { files, loadable, skippedTemplates } = rows;
    const matches = globMatcher(s.key);
    const value = s.key ? rows.value.filter(row => matches(row.key)) : rows.value;
    const consumers = s.effective && !s.targetKind
      ? [...new Set(value.map(row => row.path))].filter(path => resolveEffective(index, path).loadable).length : undefined;
    const summary = { paths: files.length, loadable, skippedTemplates, matches: value.length,
      ...(consumers === undefined ? {} : { consumers }),
      ...(value.length ? {} : { reason: !files.length ? "noPaths" : skippedTemplates === files.length ? "templatesExcluded" : "noMatchingKeys" }) };
    if (value.length < (s.minMatches ?? 0)) blocked("集合输入未达到最小命中数：" + s.as, { selector: s, ...summary });
    if (s.minConsumers && (consumers ?? 0) < s.minConsumers)
      blocked("有效消费者数量不足：" + s.as, { selector: s, ...summary });
    return { value, summary };
  }
  const doc = configFile(index, s.path)?.document;
  if (doc) {
    if (s.mode === "raw") {
      const n = property(doc, s);
      if (n)
        return {
          value: decode(n.value, s),
          source: { rawValue: n.rawValue, literal: n.value, separator: n.separator, line: n.line, range: n.valueRange },
        };
    } else if (s.mode === "effective") {
      const entries = resolveEffective(index, s.path).properties.filter(
        (p) => lower(p.section) === lower(s.section) && lower(p.key) === lower(s.key),
      );
      if (entries.length > 1) blocked("有效值不唯一", { selector: s });
      const source = entries[0];
      if (source?.value.includes("${")) blocked("有效值仍含未解析宏", { selector: s });
      if (source) return { value: decode(source.value, s), source };
    } else {
      const r = region(doc, s);
      return { value: decode(r.value, s), source: { range: r.range } };
    }
  }
  if (s.optional) return { value: null, missing: true };
  return blocked("规则输入不存在：" + s.path, { selector: s });
}
