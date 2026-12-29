import type { Diagnostic } from "@rwmod/schema";
import { countDiagnosticSources } from "./diagnostics.js";
import { pathKey } from "./paths.js";
import type {
  IndexedAsset,
  ProjectIndex,
  ProjectReference,
  ProjectReferenceKind,
  ProjectSymbol,
  ProjectSymbolKind,
} from "./types.js";

export interface PageInput {
  readonly limit?: number;
  readonly offset?: number;
}

export interface PageResult<T> {
  readonly total: number;
  readonly count: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
  readonly items: readonly T[];
}

export interface ProjectSummary {
  readonly projectId: string;
  readonly projectType: ProjectIndex["config"]["projectType"];
  readonly target: ProjectIndex["config"]["target"];
  readonly projectHash: string;
  readonly configFileCount: number;
  readonly assetCount: number;
  readonly symbolCount: number;
  readonly referenceCount: number;
  readonly diagnosticCount: number;
  readonly engineFatalCount: number;
  readonly symbolsByKind: Readonly<Record<string, number>>;
  readonly referencesByKind: Readonly<Record<string, number>>;
  readonly diagnosticsBySeverity: Readonly<Record<string, number>>;
}

export interface ProjectSymbolQueryItem extends ProjectSymbol {
  readonly outgoingReferenceCount: number;
  readonly incomingReferenceCount: number;
}

export interface ProjectAssetQueryItem {
  readonly path: string;
  readonly contentHash: string;
  readonly size: number;
  readonly visual?: IndexedAsset["visual"] | null;
}

export interface DiagnosticGroup {
  readonly code: string;
  readonly severity: Diagnostic["severity"];
  readonly count: number;
  readonly sourceCount: number;
  readonly engineFatalCount: number;
}

export interface DuplicateAssetGroup {
  readonly contentHash: string;
  readonly size: number;
  readonly duplicateBytes: number;
  readonly files: readonly { readonly path: string; readonly referenceCount: number }[];
  readonly visual?: IndexedAsset["visual"] | null;
}

export type ProjectQuery =
  | { readonly kind: "summary" }
  | ({
      readonly kind: "symbols";
      readonly symbolId?: string;
      readonly path?: string;
      readonly name?: string;
      readonly symbolKind?: ProjectSymbolKind;
    } & PageInput)
  | ({
      readonly kind: "references";
      readonly symbolId?: string;
      readonly direction?: "incoming" | "outgoing" | "both";
      readonly path?: string;
      readonly target?: string;
      readonly referenceKind?: ProjectReferenceKind;
      readonly includeExternal?: boolean;
    } & PageInput)
  | (({ readonly kind: "diagnostics" } | { readonly kind: "diagnosticSummary" }) & {
      readonly path?: string;
      readonly severity?: Diagnostic["severity"];
      readonly category?: Diagnostic["category"];
      readonly engineFatal?: boolean;
      readonly code?: string;
    } & PageInput)
  | (({ readonly kind: "assets" } | { readonly kind: "duplicateAssets" }) & {
      readonly pathPrefix?: string;
      readonly query?: string;
      readonly includeVisual?: boolean;
    } & PageInput);

export type ProjectDiagnosticQueryItem = Diagnostic & { readonly line?: number; readonly column?: number };

export type ProjectQueryResult<Q extends ProjectQuery> = {
  summary: ProjectSummary;
  symbols: PageResult<ProjectSymbolQueryItem>;
  references: PageResult<ProjectReference>;
  diagnostics: PageResult<ProjectDiagnosticQueryItem>;
  diagnosticSummary: PageResult<DiagnosticGroup>;
  assets: PageResult<ProjectAssetQueryItem>;
  duplicateAssets: PageResult<DuplicateAssetGroup>;
}[Q["kind"]];

function counts(values: readonly string[]): Readonly<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right, "en")));
}

// watcher 发布新快照时自动换键；调用方修改返回对象不影响下一次查询。
const summaries = new WeakMap<ProjectIndex, ProjectSummary>();
// 每份快照只保留最近一组引用筛选结果，连续翻页无需重复筛选和排序。
const referencePages = new WeakMap<ProjectIndex, { key: string; items: readonly ProjectReference[] }>();

export function summarizeProject(index: ProjectIndex): ProjectSummary {
  const cached = summaries.get(index);
  if (cached) return structuredClone(cached);
  const summary = {
    projectId: index.config.projectId,
    projectType: index.config.projectType,
    target: index.config.target,
    projectHash: index.projectHash,
    configFileCount: index.configFiles.length,
    assetCount: index.assets.length,
    symbolCount: index.symbols.length,
    referenceCount: index.references.length,
    diagnosticCount: index.diagnostics.length,
    engineFatalCount: index.diagnostics.filter((diagnostic) => diagnostic.engineFatal).length,
    symbolsByKind: counts(index.symbols.map((symbol) => symbol.kind)),
    referencesByKind: counts(index.references.map((reference) => reference.kind)),
    diagnosticsBySeverity: counts(index.diagnostics.map((diagnostic) => diagnostic.severity)),
  };
  summaries.set(index, summary);
  return structuredClone(summary);
}

export function paginateProjectItems<T>(items: readonly T[], input: PageInput): PageResult<T> {
  const limit = input.limit ?? 10;
  const offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("查询 limit 必须是 1..50 的整数");
  if (!Number.isInteger(offset) || offset < 0 || offset > 2_147_483_647) {
    throw new Error("查询 offset 必须是非负整数");
  }
  const selected = items.slice(offset, offset + limit);
  const hasMore = offset + selected.length < items.length;
  return {
    total: items.length,
    count: selected.length,
    offset,
    hasMore,
    ...(hasMore ? { nextOffset: offset + selected.length } : {}),
    items: selected,
  };
}

function queryPathKey(input: string): string {
  if (input.replaceAll("\\", "/").split("/").includes("..")) throw new Error("项目内路径不能包含 .. 片段");
  return pathKey(input);
}

function textKey(input: string): string {
  return input.normalize("NFC").toLowerCase();
}

function referenceMatches(reference: ProjectReference, symbolId: string, direction: string): boolean {
  const outgoing = reference.sourceSymbolId === symbolId;
  const incoming = reference.resolvedSymbolIds.includes(symbolId);
  return direction === "incoming" ? incoming : direction === "outgoing" ? outgoing : incoming || outgoing;
}

const severityRank = { error: 0, warning: 1, info: 2 } as const;

function groupItems<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

function groupDiagnostics(items: readonly Diagnostic[]): DiagnosticGroup[] {
  return groupItems(items, d => d.severity + ":" + d.code).map(rows => ({
    code: rows[0]!.code,
    severity: rows[0]!.severity,
    count: rows.length,
    sourceCount: countDiagnosticSources(rows),
    engineFatalCount: rows.filter(d => d.engineFatal).length,
  })).sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || b.count - a.count || a.code.localeCompare(b.code, "en"));
}

function duplicateAssets(index: ProjectIndex, matches: (asset: IndexedAsset) => boolean, query: PageInput & { includeVisual?: boolean }): PageResult<DuplicateAssetGroup> {
  const duplicates = groupItems(index.assets, asset => asset.contentHash)
    .filter(group => group.length > 1 && group.some(matches))
    .map(files => ({ files, duplicateBytes: files[0]!.size * (files.length - 1) }))
    .sort((a, b) => b.duplicateBytes - a.duplicateBytes || a.files[0]!.contentHash.localeCompare(b.files[0]!.contentHash, "en"));
  const page = paginateProjectItems(duplicates, query);
  if (!page.count) return { ...page, items: [] };
  const ids = new Map(index.symbols.filter(s => s.kind === "asset").map(s => [s.path, s.symbolId]));
  const uses = new Map<string, number>();
  for (const ref of index.references) {
    if (ref.kind !== "assetUse" || ref.effective === false || ref.external) continue;
    for (const id of ref.resolvedSymbolIds) uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  return { ...page, items: page.items.map(({ files, duplicateBytes }) => ({
    contentHash: files[0]!.contentHash, size: files[0]!.size, duplicateBytes,
    ...(query.includeVisual ? { visual: files[0]!.visual ?? null } : {}),
    files: files.sort((a, b) => a.path.localeCompare(b.path, "en"))
      .map(({ path }) => ({ path, referenceCount: uses.get(ids.get(path)!) ?? 0 })),
  })) };
}

export function queryProject<Q extends ProjectQuery>(index: ProjectIndex, query: Q): ProjectQueryResult<Q> {
  if (query.kind === "summary") return summarizeProject(index) as ProjectQueryResult<Q>;
  if (query.kind === "symbols") {
    const name = query.name === undefined ? undefined : textKey(query.name);
    const path = query.path === undefined ? undefined : queryPathKey(query.path);
    const items = index.symbols
      .filter((symbol) => query.symbolId === undefined || symbol.symbolId === query.symbolId)
      .filter((symbol) => path === undefined || pathKey(symbol.path) === path)
      .filter((symbol) => name === undefined || textKey(symbol.name) === name)
      .filter((symbol) => query.symbolKind === undefined || symbol.kind === query.symbolKind)
      .sort((left, right) => left.symbolId.localeCompare(right.symbolId, "en"));
    const selected = paginateProjectItems(items, query);
    const ids = new Set(selected.items.map((symbol) => symbol.symbolId));
    const outgoing = new Map<string, number>();
    const incoming = new Map<string, number>();
    for (const reference of index.references) {
      if (ids.has(reference.sourceSymbolId)) outgoing.set(reference.sourceSymbolId, (outgoing.get(reference.sourceSymbolId) ?? 0) + 1);
      for (const id of new Set(reference.resolvedSymbolIds)) {
        if (ids.has(id)) incoming.set(id, (incoming.get(id) ?? 0) + 1);
      }
    }
    return { ...selected, items: selected.items.map((symbol) => ({ ...symbol, outgoingReferenceCount: outgoing.get(symbol.symbolId) ?? 0,
      incomingReferenceCount: incoming.get(symbol.symbolId) ?? 0 })) } as unknown as ProjectQueryResult<Q>;
  }
  if (query.kind === "references") {
    const direction = query.direction ?? "both";
    const path = query.path === undefined ? undefined : queryPathKey(query.path);
    const target = query.target === undefined ? undefined : textKey(query.target);
    const key = JSON.stringify([query.symbolId, direction, path, target, query.referenceKind, query.includeExternal === true]);
    const cached = referencePages.get(index);
    if (cached?.key === key) return paginateProjectItems(cached.items, query) as ProjectQueryResult<Q>;
    const items = index.references
      .filter(reference => (query.includeExternal === true || !reference.external)
        && (query.referenceKind === undefined || reference.kind === query.referenceKind)
        && (query.symbolId === undefined || referenceMatches(reference, query.symbolId, direction))
        && (path === undefined || pathKey(reference.path) === path || reference.consumerPath !== undefined && pathKey(reference.consumerPath) === path)
        && (target === undefined || textKey(reference.target).includes(target)))
      .sort((left, right) => left.referenceId.localeCompare(right.referenceId, "en"));
    referencePages.set(index, { key, items });
    return paginateProjectItems(items, query) as ProjectQueryResult<Q>;
  }
  if (query.kind === "diagnostics" || query.kind === "diagnosticSummary") {
    const path = query.path === undefined ? undefined : queryPathKey(query.path);
    const items = index.diagnostics
      .filter((diagnostic) => path === undefined || (diagnostic.path !== undefined && pathKey(diagnostic.path) === path) || typeof diagnostic.details["consumerPath"] === "string" && pathKey(diagnostic.details["consumerPath"]) === path)
      .filter((diagnostic) => query.severity === undefined || diagnostic.severity === query.severity)
      .filter((diagnostic) => query.category === undefined || diagnostic.category === query.category)
      .filter((diagnostic) => query.code === undefined || diagnostic.code === query.code)
      .filter((diagnostic) => query.engineFatal === undefined || (diagnostic.engineFatal === true) === query.engineFatal);
    if (query.kind === "diagnosticSummary") return paginateProjectItems(groupDiagnostics(items), query) as ProjectQueryResult<Q>;
    items.sort((left, right) => severityRank[left.severity] - severityRank[right.severity]
      || (left.path ?? "").localeCompare(right.path ?? "", "en")
      || (left.range?.startByte ?? 0) - (right.range?.startByte ?? 0) || left.diagnosticId.localeCompare(right.diagnosticId, "en"));
    const selected = paginateProjectItems(items, query);
    const files = new Map(index.configFiles.map((file) => [file.path, file]));
    return { ...selected, items: selected.items.map((diagnostic) => {
      const document = diagnostic.path === undefined ? undefined : files.get(diagnostic.path)?.document;
      if (document === undefined || diagnostic.range === undefined) return diagnostic;
      const start = diagnostic.range.startByte;
      const node = document.nodes.find((candidate) => start >= candidate.range.startByte && start < candidate.range.endByte);
      if (node === undefined) return diagnostic;
      const precedingLines = new TextDecoder().decode(document.source.subarray(node.contentRange.startByte, start)).split(/\r\n|\n|\r/u);
      const column = Array.from(precedingLines.at(-1) ?? "").length + 1;
      return { ...diagnostic, line: node.line + precedingLines.length - 1, column };
    }) } as unknown as ProjectQueryResult<Q>;
  }
  const prefix = query.pathPrefix === undefined ? undefined : queryPathKey(query.pathPrefix);
  const search = query.query === undefined ? undefined : textKey(query.query);
  const matches = (asset: IndexedAsset) => (prefix === undefined || pathKey(asset.path).startsWith(prefix))
    && (search === undefined || textKey(asset.path).includes(search));
  if (query.kind === "duplicateAssets") return duplicateAssets(index, matches, query) as ProjectQueryResult<Q>;
  const page = paginateProjectItems(index.assets.filter(matches).sort((a, b) => a.path.localeCompare(b.path, "en")), query);
  return { ...page, items: page.items.map((asset) => ({
    path: asset.path,
    contentHash: asset.contentHash,
    size: asset.size,
    ...(query.includeVisual === true ? { visual: asset.visual ?? null } : {}),
  })) } as unknown as ProjectQueryResult<Q>;
}
