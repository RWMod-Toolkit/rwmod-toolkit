import { canonicalJson, type JsonValue } from "@rwmod/schema";
import { resolveEffective } from "./effective.js";
import type { ProjectIndex, ProjectReference, ProjectSymbol } from "./types.js";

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

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function mapDiff<T>(
  before: ReadonlyMap<string, T>,
  after: ReadonlyMap<string, T>,
  equal: (left: T, right: T) => boolean,
): readonly ProjectDiffItem<T>[] {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort((left, right) => left.localeCompare(right, "en"));
  const result: ProjectDiffItem<T>[] = [];
  for (const key of keys) {
    if (!before.has(key)) {
      result.push({ kind: "added", key, after: after.get(key)! });
      continue;
    }
    if (!after.has(key)) {
      result.push({ kind: "removed", key, before: before.get(key)! });
      continue;
    }
    const left = before.get(key)!;
    const right = after.get(key)!;
    if (!equal(left, right)) result.push({ kind: "modified", key, before: left, after: right });
  }
  return result;
}

function fileMap(index: ProjectIndex): ReadonlyMap<string, { readonly hash: string; readonly size: number }> {
  return new Map(index.configFiles.map((file) => [file.path, { hash: file.contentHash, size: file.size }]));
}

function assetMap(index: ProjectIndex): ReadonlyMap<string, { readonly hash: string; readonly size: number }> {
  return new Map(index.assets.map((asset) => [asset.path, { hash: asset.contentHash, size: asset.size }]));
}

function symbolValue(symbol: ProjectSymbol): JsonValue {
  return json({
    kind: symbol.kind,
    name: symbol.name,
    path: symbol.path,
    ...(symbol.section === undefined ? {} : { section: symbol.section }),
    metadata: symbol.metadata,
  });
}

function symbolMap(index: ProjectIndex): ReadonlyMap<string, JsonValue> {
  return new Map(index.symbols.map((symbol) => [symbol.symbolId, symbolValue(symbol)]));
}

function referenceValue(reference: ProjectReference): JsonValue {
  return json({
    kind: reference.kind,
    path: reference.path,
    ...(reference.propertyKey === undefined ? {} : { propertyKey: reference.propertyKey }),
    target: reference.target,
    ...(reference.targetKind === undefined ? {} : { targetKind: reference.targetKind }),
    external: reference.external,
    resolvedSymbolIds: reference.resolvedSymbolIds,
  });
}

function referenceMap(index: ProjectIndex): ReadonlyMap<string, JsonValue> {
  return new Map(index.references.map((reference) => [reference.referenceId, referenceValue(reference)]));
}

function diagnosticValue(diagnostic: ProjectIndex["diagnostics"][number]): JsonValue {
  return json({
    code: diagnostic.code,
    category: diagnostic.category,
    severity: diagnostic.severity,
    ...(diagnostic.engineFatal === undefined ? {} : { engineFatal: diagnostic.engineFatal }),
    message: diagnostic.message,
    ...(diagnostic.path === undefined ? {} : { path: diagnostic.path }),
    ...(diagnostic.specId === undefined ? {} : { specId: diagnostic.specId }),
    existing: diagnostic.existing,
    details: diagnostic.details,
  });
}

function diagnosticMap(index: ProjectIndex): ReadonlyMap<string, JsonValue> {
  return new Map(index.diagnostics.map((diagnostic) => [diagnostic.diagnosticId, diagnosticValue(diagnostic)]));
}

function effectiveMap(index: ProjectIndex, path: string): ReadonlyMap<string, {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}> {
  const result = resolveEffective(index, path);
  return new Map(result.properties.map((property) => [
    `${property.section.toLocaleLowerCase("en")}\0${property.key.toLocaleLowerCase("en")}`,
    { section: property.section, key: property.key, value: property.value },
  ]));
}

function equalJson(left: JsonValue, right: JsonValue): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function diffProjectIndexes(before: ProjectIndex, after: ProjectIndex): ProjectDiffResult {
  if (before.config.projectId !== after.config.projectId) {
    throw new Error(`只能比较同一 projectId：${before.config.projectId} 与 ${after.config.projectId}`);
  }
  const files = mapDiff(fileMap(before), fileMap(after), (left, right) => equalJson(json(left), json(right)));
  const assets = mapDiff(assetMap(before), assetMap(after), (left, right) => equalJson(json(left), json(right)));
  const symbols = mapDiff(symbolMap(before), symbolMap(after), equalJson);
  const references = mapDiff(referenceMap(before), referenceMap(after), equalJson);
  const diagnostics = mapDiff(diagnosticMap(before), diagnosticMap(after), equalJson);
  const paths = [...new Set([
    ...before.configFiles.filter((file) => file.path.toLocaleLowerCase("en").endsWith(".ini")).map((file) => file.path),
    ...after.configFiles.filter((file) => file.path.toLocaleLowerCase("en").endsWith(".ini")).map((file) => file.path),
  ])].sort((left, right) => left.localeCompare(right, "en"));
  const effective = paths.flatMap((path) => {
    if (!before.configFiles.some((file) => file.path === path) || !after.configFiles.some((file) => file.path === path)) return [];
    const properties = mapDiff(effectiveMap(before, path), effectiveMap(after, path), equalJson);
    return properties.length === 0 ? [] : [{ path, properties }];
  });
  return {
    projectId: before.config.projectId,
    beforeProjectHash: before.projectHash,
    afterProjectHash: after.projectHash,
    files,
    assets,
    symbols,
    references,
    diagnostics,
    effective,
    changed: files.length > 0 || assets.length > 0 || symbols.length > 0 || references.length > 0
      || diagnostics.length > 0 || effective.length > 0,
  };
}
