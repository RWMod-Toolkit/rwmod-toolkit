import { existsSync } from "node:fs";
import { createDefaultProjectConfig } from "./config.js";
import { kernel, type NativeProject } from "@rwmod/parser";
import type { Diagnostic, ProjectConfig } from "@rwmod/schema";
import type { IndexedAsset, IndexedConfigFile, ProjectIndex, ProjectReference, ProjectSymbol } from "./types.js";

export interface AnalysisResult {
  readonly symbols: readonly ProjectSymbol[];
  readonly references: readonly ProjectReference[];
  readonly diagnostics: readonly Diagnostic[];
}

// 候选计划可能替换配置文档但沿用旧引用，必须按文档集合隔离快照。
const projects = new WeakMap<readonly IndexedConfigFile[], NativeProject>();

function project(config: ProjectConfig, files: readonly IndexedConfigFile[], assets: readonly IndexedAsset[]) {
  return new kernel.NativeProject(JSON.stringify(config),
    files.map(({ path, contentHash, document }) => ({ path, contentHash, source: document.source })),
    JSON.stringify(assets));
}

export function nativeProject(index: Pick<ProjectIndex, "config" | "configFiles" | "references">) {
  let snapshot = projects.get(index.configFiles);
  if (!snapshot) {
    if ("assets" in index && "diagnostics" in index && "symbols" in index && "projectHash" in index) {
      const full = index as ProjectIndex;
      snapshot = project(full.config, full.configFiles, full.assets);
      snapshot.complete(full.projectHash, JSON.stringify(full.diagnostics), JSON.stringify(full.symbols), JSON.stringify(full.references));
      return snapshot;
    }
    snapshot = project(index.config, index.configFiles, []);
    snapshot.inheritance();
    projects.set(index.configFiles, snapshot);
  }
  return snapshot;
}

export function bindProject(files: readonly IndexedConfigFile[], project: NativeProject) {
  projects.set(files, project);
}

export function previousProject(files: readonly IndexedConfigFile[]) {
  return projects.get(files);
}

export function buildSymbols(files: readonly IndexedConfigFile[], assets: readonly IndexedAsset[]): readonly ProjectSymbol[] {
  return JSON.parse(project(createDefaultProjectConfig("symbols"), files, assets).symbols());
}

export function hasMapCompanion(asset: IndexedAsset): boolean {
  if (!/_map\.png$/iu.test(asset.path)) return false;
  const stem = asset.absolutePath.slice(0, -8);
  return existsSync(stem + ".tmx") || existsSync(stem + ".TMX");
}

export function fileInheritance(config: ProjectConfig, files: readonly IndexedConfigFile[]): readonly ProjectReference[] {
  const snapshot = project(config, files, []);
  const references: ProjectReference[] = JSON.parse(snapshot.inheritance());
  projects.set(files, snapshot);
  return references;
}

export function analyzeProject(config: ProjectConfig, files: readonly IndexedConfigFile[], assets: readonly IndexedAsset[],
  includeOrphanAssetDiagnostics: boolean): AnalysisResult {
  const snapshot = project(config, files, assets);
  const [symbols, references, diagnostics]: [ProjectSymbol[], ProjectReference[], Diagnostic[]] =
    JSON.parse(snapshot.analyze(includeOrphanAssetDiagnostics));
  projects.set(files, snapshot);
  return { symbols, references, diagnostics };
}
