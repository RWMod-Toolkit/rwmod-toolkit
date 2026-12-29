import type { JsonValue } from "@rwmod/schema";
import { nativeProject } from "./analysis.js";
import type { ProjectIndex } from "./types.js";

export type ProjectDiffKind = "added" | "removed" | "modified";

export interface ProjectDiffItem<T = JsonValue> {
  readonly kind: ProjectDiffKind;
  readonly key: string;
  readonly before?: T;
  readonly after?: T;
}

export interface EffectivePropertyDiff {
  readonly path: string;
  readonly properties: readonly ProjectDiffItem<{
    readonly section: string;
    readonly key: string;
    readonly value: string;
  }>[];
}

export interface ProjectDiffResult {
  readonly projectId: string;
  readonly beforeProjectHash: string;
  readonly afterProjectHash: string;
  readonly files: readonly ProjectDiffItem<{ readonly hash: string; readonly size: number }>[];
  readonly assets: readonly ProjectDiffItem<{ readonly hash: string; readonly size: number }>[];
  readonly symbols: readonly ProjectDiffItem<JsonValue>[];
  readonly references: readonly ProjectDiffItem<JsonValue>[];
  readonly diagnostics: readonly ProjectDiffItem<JsonValue>[];
  readonly effective: readonly EffectivePropertyDiff[];
  readonly changed: boolean;
}

export function diffProjectIndexes(before: ProjectIndex, after: ProjectIndex): ProjectDiffResult {
  return JSON.parse(nativeProject(before).diff(nativeProject(after)));
}
