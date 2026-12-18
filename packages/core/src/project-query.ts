import type { Diagnostic } from "@rwmod/schema";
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
  | ({
      readonly kind: "diagnostics";
      readonly path?: string;
      readonly severity?: Diagnostic["severity"];
      readonly category?: Diagnostic["category"];
      readonly engineFatal?: boolean;
      readonly code?: string;
    } & PageInput)
  | ({
      readonly kind: "assets";
      readonly pathPrefix?: string;
      readonly query?: string;
      readonly includeVisual?: boolean;
    } & PageInput);

export type ProjectDiagnosticQueryItem = Diagnostic & { readonly line?: number; readonly column?: number };

export type ProjectQueryResult<Q extends ProjectQuery> =
  Q extends { readonly kind: "summary" } ? ProjectSummary
    : Q extends { readonly kind: "symbols" } ? PageResult<ProjectSymbolQueryItem>
      : Q extends { readonly kind: "references" } ? PageResult<ProjectReference>
        : Q extends { readonly kind: "diagnostics" } ? PageResult<ProjectDiagnosticQueryItem>
          : PageResult<ProjectAssetQueryItem>;

function counts(values: readonly string[]): Readonly<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right, "en")));
}

// watcher 发布新快照时自动换键；调用方修改返回对象不影响下一次查询。
const summaries = new WeakMap<ProjectIndex, ProjectSummary>();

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
    const items = index.references
      .filter((reference) => query.symbolId === undefined || referenceMatches(reference, query.symbolId, direction))
      .filter((reference) => path === undefined || pathKey(reference.path) === path || reference.consumerPath !== undefined && pathKey(reference.consumerPath) === path)
      .filter((reference) => target === undefined || textKey(reference.target).includes(target))
      .filter((reference) => query.referenceKind === undefined || reference.kind === query.referenceKind)
      .filter((reference) => query.includeExternal === true || !reference.external)
      .sort((left, right) => left.referenceId.localeCompare(right.referenceId, "en"));
    return paginateProjectItems(items, query) as ProjectQueryResult<Q>;
  }
  if (query.kind === "diagnostics") {
    const path = query.path === undefined ? undefined : queryPathKey(query.path);
    const items = index.diagnostics
      .filter((diagnostic) => path === undefined || (diagnostic.path !== undefined && pathKey(diagnostic.path) === path) || typeof diagnostic.details["consumerPath"] === "string" && pathKey(diagnostic.details["consumerPath"]) === path)
      .filter((diagnostic) => query.severity === undefined || diagnostic.severity === query.severity)
      .filter((diagnostic) => query.category === undefined || diagnostic.category === query.category)
      .filter((diagnostic) => query.code === undefined || diagnostic.code === query.code)
      .filter((diagnostic) => query.engineFatal === undefined || (diagnostic.engineFatal === true) === query.engineFatal)
      .sort((left, right) => {
        const severityRank = { error: 0, warning: 1, info: 2 } as const;
        return severityRank[left.severity] - severityRank[right.severity] || (left.path ?? "").localeCompare(right.path ?? "", "en") ||
          (left.range?.startByte ?? 0) - (right.range?.startByte ?? 0) || left.diagnosticId.localeCompare(right.diagnosticId, "en");
      });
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
  const items = index.assets
    .filter((asset) => prefix === undefined || pathKey(asset.path).startsWith(prefix))
    .filter((asset) => search === undefined || textKey(asset.path).includes(search))
    .map((asset) => ({
      path: asset.path,
      contentHash: asset.contentHash,
      size: asset.size,
      ...(query.includeVisual === true ? { visual: asset.visual ?? null } : {}),
    }))
    .sort((left, right) => left.path.localeCompare(right.path, "en"));
  return paginateProjectItems(items, query) as ProjectQueryResult<Q>;
}
