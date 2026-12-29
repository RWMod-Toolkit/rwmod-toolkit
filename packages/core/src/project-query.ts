import type { Diagnostic } from "@rwmod/schema";
import { nativeProject } from "./analysis.js";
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

export function summarizeProject(index: ProjectIndex): ProjectSummary {
  return JSON.parse(nativeProject(index).query("summary", "{}"));
}

export function projectPage(input: PageInput) {
  const limit = input.limit ?? 10;
  const offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("查询 limit 必须是 1..50 的整数");
  if (!Number.isInteger(offset) || offset < 0 || offset > 2_147_483_647) {
    throw new Error("查询 offset 必须是非负整数");
  }
  return { limit, offset };
}

export function paginateProjectItems<T>(items: readonly T[], input: PageInput): PageResult<T> {
  const { limit, offset } = projectPage(input);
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

export function queryProject<Q extends ProjectQuery>(index: ProjectIndex, query: Q): ProjectQueryResult<Q> {
  if (query.kind === "summary") return summarizeProject(index) as ProjectQueryResult<Q>;
  const page = projectPage(query);
  const project = nativeProject(index);
  switch (query.kind) {
    case "diagnostics":
    case "diagnosticSummary":
      return JSON.parse(project.query("diagnostics", JSON.stringify({ ...query, ...page, summary: query.kind === "diagnosticSummary" })));
    case "assets":
    case "duplicateAssets":
      return JSON.parse(project.query("assets", JSON.stringify({ ...page, prefix: query.pathPrefix, query: query.query,
        visual: query.includeVisual, duplicates: query.kind === "duplicateAssets" })));
    case "references":
      return JSON.parse(project.query("references", JSON.stringify({ ...query, ...page, kind: query.referenceKind })));
    case "symbols":
      return JSON.parse(project.query("symbols", JSON.stringify({ ...query, ...page, kind: query.symbolKind })));
  }
}
