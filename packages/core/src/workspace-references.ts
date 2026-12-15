import { makeStableId } from "@rwmod/schema";
import type {
  ProjectIndex,
  ProjectReference,
  ProjectReferenceKind,
  ProjectSymbol,
  ProjectSymbolKind,
} from "./types.js";
import { pathKey } from "./paths.js";

export type WorkspaceReferenceStatus = "resolved" | "ambiguous" | "unresolved" | "engine";

export interface WorkspaceReferenceCandidate {
  readonly projectId: string;
  readonly symbolId: string;
  readonly path: string;
  readonly kind: ProjectSymbolKind;
  readonly name: string;
}

export interface WorkspaceReferenceItem {
  readonly workspaceReferenceId: string;
  readonly sourceProjectId: string;
  readonly sourceProjectHash: string;
  readonly reference: ProjectReference;
  readonly status: WorkspaceReferenceStatus;
  readonly candidates: readonly WorkspaceReferenceCandidate[];
  readonly targetProjectId?: string;
  readonly targetSymbolId?: string;
}

export interface WorkspaceReferenceQuery {
  readonly sourceProjectId?: string;
  readonly target?: string;
  readonly referenceKind?: ProjectReferenceKind;
  readonly status?: WorkspaceReferenceStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export interface WorkspaceReferenceResult {
  readonly projectIds: readonly string[];
  readonly sourceProjectId: string | null;
  readonly total: number;
  readonly count: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
  readonly items: readonly WorkspaceReferenceItem[];
}

function textKey(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase("en");
}

function matchesTarget(reference: ProjectReference, symbol: ProjectSymbol): boolean {
  if (reference.targetKind !== undefined && reference.targetKind !== symbol.kind) return false;
  if (symbol.kind === "file" || symbol.kind === "asset") return pathKey(symbol.path) === pathKey(reference.target);
  return textKey(symbol.name) === textKey(reference.target);
}

function candidate(projectId: string, symbol: ProjectSymbol): WorkspaceReferenceCandidate {
  return {
    projectId,
    symbolId: symbol.symbolId,
    path: symbol.path,
    kind: symbol.kind,
    name: symbol.name,
  };
}

function statusFor(reference: ProjectReference, candidates: readonly WorkspaceReferenceCandidate[]): WorkspaceReferenceStatus {
  if (reference.externalNamespace === "CORE") return "engine";
  if (candidates.length === 0) return "unresolved";
  return candidates.length === 1 ? "resolved" : "ambiguous";
}

/**
 * 在多个只读 ProjectIndex 之间解析 CORE/SHARED 外部引用。
 * 解析结果只描述事实，不改变任何索引、项目文件或引用目标。
 */
export function queryWorkspaceReferences(
  indexes: readonly ProjectIndex[],
  query: WorkspaceReferenceQuery = {},
): WorkspaceReferenceResult {
  const byId = new Map(indexes.map((index) => [index.config.projectId, index]));
  const projectIds = [...byId.keys()].sort((left, right) => left.localeCompare(right, "en"));
  const sourceProjectId = query.sourceProjectId ?? null;
  if (sourceProjectId !== null && !byId.has(sourceProjectId)) {
    throw new Error(`工作区不存在源项目：${sourceProjectId}`);
  }
  const sources = sourceProjectId === null
    ? indexes
    : [byId.get(sourceProjectId) as ProjectIndex];
  const items: WorkspaceReferenceItem[] = [];
  for (const source of sources) {
    for (const reference of source.references) {
      if (!reference.external) continue;
      if (query.referenceKind !== undefined && reference.kind !== query.referenceKind) continue;
      if (query.target !== undefined && !textKey(reference.target).includes(textKey(query.target))) continue;
      const candidates: WorkspaceReferenceCandidate[] = [];
      if (reference.externalNamespace !== "CORE") {
        for (const target of indexes) {
          if (target.config.projectId === source.config.projectId) continue;
          for (const symbol of target.symbols) {
            if (matchesTarget(reference, symbol)) candidates.push(candidate(target.config.projectId, symbol));
          }
        }
      }
      candidates.sort((left, right) =>
        left.projectId.localeCompare(right.projectId, "en") || left.symbolId.localeCompare(right.symbolId, "en"));
      const status = statusFor(reference, candidates);
      if (query.status !== undefined && status !== query.status) continue;
      const first = status === "resolved" ? candidates[0] : undefined;
      const workspaceReferenceId = makeStableId("workspace-reference", {
        sourceProjectId: source.config.projectId,
        referenceId: reference.referenceId,
        targetProjects: projectIds,
      });
      items.push({
        workspaceReferenceId,
        sourceProjectId: source.config.projectId,
        sourceProjectHash: source.projectHash,
        reference,
        status,
        candidates,
        ...(first === undefined ? {} : { targetProjectId: first.projectId, targetSymbolId: first.symbolId }),
      });
    }
  }
  items.sort((left, right) => left.workspaceReferenceId.localeCompare(right.workspaceReferenceId, "en"));
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 50;
  if (!Number.isInteger(offset) || offset < 0) throw new Error("工作区引用 offset 必须是非负整数");
  if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error("工作区引用 limit 必须是 1..1000");
  const selected = items.slice(offset, offset + limit);
  const hasMore = offset + selected.length < items.length;
  return {
    projectIds,
    sourceProjectId,
    total: items.length,
    count: selected.length,
    offset,
    hasMore,
    ...(hasMore ? { nextOffset: offset + selected.length } : {}),
    items: selected,
  };
}
