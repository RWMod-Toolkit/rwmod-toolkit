import { extname } from "node:path";
import type { PropertyNode } from "@rwmod/parser";
import { nativeProject } from "./analysis.js";
import { pathKey } from "./paths.js";
import type { EffectiveResult, IndexedConfigFile, ProjectIndex } from "./types.js";

type EffectiveIndex = Pick<ProjectIndex, "config" | "configFiles" | "references">;

interface EffectiveLookups {
  readonly files: ReadonlyMap<string, IndexedConfigFile>;
  readonly parents: ReadonlyMap<string, readonly string[]>;
  readonly directoryTemplates: ReadonlyMap<string, string>;
}

const lookupCache = new WeakMap<EffectiveIndex, EffectiveLookups>();

function effectiveLookups(index: EffectiveIndex): EffectiveLookups {
  const cached = lookupCache.get(index);
  if (cached !== undefined) return cached;

  const files = new Map(index.configFiles.map((file) => [pathKey(file.path), file]));
  const parents = new Map<string, string[]>();
  const directoryTemplates = new Map<string, string>();
  const latestCopyFrom = new Map<string, number>();
  for (const reference of index.references) {
    if (reference.kind !== "fileInherits" || reference.external || reference.resolvedSymbolIds.length === 0) continue;
    const key = pathKey(reference.path);
    if (reference.propertyKey === "@all-units.template") {
      directoryTemplates.set(key, reference.target);
    } else if (reference.propertyKey === "copyFrom") {
      const previous = latestCopyFrom.get(key) ?? -1;
      const position = reference.valueRange?.startByte ?? reference.range?.startByte ?? 0;
      if (position < previous) continue;
      const targets = position === previous ? parents.get(key) ?? [] : [];
      targets.push(reference.target);
      parents.set(key, targets);
      latestCopyFrom.set(key, position);
    }
  }
  const lookups = { files, parents, directoryTemplates };
  lookupCache.set(index, lookups);
  return lookups;
}

export function inheritancePath(index: EffectiveIndex, consumer: string, source: string): string[] {
  const { parents, directoryTemplates } = effectiveLookups(index);
  const seen = new Set<string>();
  const queue = [[consumer]];
  for (const chain of queue) {
    const last = pathKey(chain.at(-1)!);
    if (last === pathKey(source)) return chain;
    if (seen.has(last)) continue;
    seen.add(last);
    for (const parent of parents.get(last) ?? []) queue.push([...chain, parent]);
    const template = chain.length === 1 ? directoryTemplates.get(last) : undefined;
    if (template) queue.push([...chain, template]);
  }
  return [consumer];
}

export function isLoadableEntry(file: IndexedConfigFile): boolean {
  if (extname(file.path).toLowerCase() !== ".ini") return false;
  const flag = file.document.nodes.findLast((node): node is PropertyNode =>
    node.kind === "property" && node.section === "core" &&
    node.key === "dont_load");
  return !["true", "1"].includes(flag?.value.toLowerCase() ?? "");
}

const effectiveCache = new WeakMap<EffectiveIndex, Map<string, EffectiveResult>>();
const autoTriggerIntervals: Readonly<Record<string, number>> = { everyframe: 1, every4frames: 4, every8frames: 8 };

export function autoTriggerIntervalTicks(rate: string): number | null {
  const key = rate.toLowerCase();
  return Object.hasOwn(autoTriggerIntervals, key) ? autoTriggerIntervals[key] ?? null : null;
}

export function resolveEffective(index: EffectiveIndex, path: string, sectionFilter?: string): EffectiveResult {
  let cache = effectiveCache.get(index);
  if (cache === undefined) {
    cache = new Map();
    effectiveCache.set(index, cache);
  }
  const key = pathKey(path);
  const cached = cache.get(key) ?? JSON.parse(nativeProject(index).resolve(path)) as EffectiveResult;
  cache.set(key, cached);
  if (sectionFilter === undefined) return cached;
  const match = sectionFilter.toLowerCase();
  return {
    ...cached,
    sections: cached.sections.filter((section) => section.name.toLowerCase() === match),
    properties: cached.properties.filter((property) => property.section.toLowerCase() === match),
  };
}
