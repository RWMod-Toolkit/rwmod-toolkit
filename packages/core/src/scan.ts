import { kernel } from "@rwmod/parser";
import { canonicalJson, sha256, type ProjectConfig, ProjectConfigSchema, type JsonValue } from "@rwmod/schema";
import { bindProject, previousProject } from "./analysis.js";
import { loadProjectConfig } from "./config.js";
import { resolveEffective } from "./effective.js";
import type { IndexedConfigFile, ProjectIndex, ScanOptions } from "./types.js";

export function indexedProjectHash(config: ProjectConfig, files: { path: string; hash: string }[]) {
  return sha256(canonicalJson({ config: JSON.parse(JSON.stringify(config)) as JsonValue, files }));
}

/** 仅统计本次请求实际扫描的配置与素材，不含叠加内容、项目清单和外部图进程。 */
export interface ScanMetrics {
  scans: number;
  bytesRead: number;
  reusedConfigs: number;
  reusedAssets: number;
}

type ProjectScanOptions = ScanOptions & {
  readonly metrics?: ScanMetrics;
  readonly overlay?: ReadonlyMap<string, Uint8Array | null>;
  readonly sourceRoot?: string;
  readonly searchParents?: boolean;
  readonly baseline?: Pick<ProjectIndex, "configFiles" | "assets">;
};
export type ScanReadOptions = Pick<ProjectScanOptions, "signal" | "metrics">;

let recent: WeakRef<ProjectIndex> | undefined;

async function snapshot(path: string, options: ProjectScanOptions, mode: "all" | "hash" | "inheritance" | "config"): Promise<ProjectIndex> {
  const { signal, metrics } = options;
  signal?.throwIfAborted();
  const loaded = await loadProjectConfig(path, { allowMissing: true, searchParents: options.searchParents ?? true });
  const content = options.overlay?.get("rwmod.config.json");
  const config = content ? ProjectConfigSchema.parse(JSON.parse(new TextDecoder().decode(content))) : loaded.config;
  const root = options.sourceRoot ?? loaded.root;
  const prior = recent?.deref();
  const baseline = mode === "all" ? options.baseline ?? (prior?.root === root ? prior : undefined) : undefined;
  const changes = Array.from(options.overlay ?? [], ([path, source]) => source ? { path, source } : { path });
  signal?.throwIfAborted();
  const native = await kernel.scan(JSON.stringify(config), loaded.configPath, root, mode,
    options.includeOrphanAssetDiagnostics ?? true, changes, baseline && previousProject(baseline.configFiles), signal);
  signal?.throwIfAborted();
  const info: Pick<ProjectIndex, "assets" | "projectHash" | "root"> & {
    configFiles: Omit<IndexedConfigFile, "document">[]; bytesRead: number;
  } = JSON.parse(native.info());
  const cached = new Map(baseline?.configFiles.map(file => [file.path, file]));
  if (metrics) {
    metrics.scans++;
    metrics.bytesRead += info.bytesRead;
    const assets = new Map(baseline?.assets.map(a => [a.path, a.contentHash]));
    metrics.reusedAssets += info.assets.filter(a => assets.get(a.path) === a.contentHash).length;
  }

  // Node 扩展按需读取文档和引用，普通查询直接在 Rust 快照上完成。
  const configFiles = info.configFiles.map((file, n): IndexedConfigFile => {
    const old = cached.get(file.path);
    if (old?.contentHash === file.contentHash && old.absolutePath === file.absolutePath) {
      if (metrics) metrics.reusedConfigs++;
      const existing = Object.getOwnPropertyDescriptor(old, "document");
      if (existing?.value) return old;
    }
    let document: IndexedConfigFile["document"] | undefined;
    return { ...file, get document() {
      if (!document) {
        const { source, metadata } = native.document(n);
        document = { source, ...JSON.parse(metadata) } as IndexedConfigFile["document"];
        Object.defineProperty(this, "document", { value: document, enumerable: true });
      }
      return document;
    } };
  });
  bindProject(configFiles, native);
  let symbols: ProjectIndex["symbols"] | undefined;
  let references: ProjectIndex["references"] | undefined;
  let diagnostics: ProjectIndex["diagnostics"] | undefined;
  const result: ProjectIndex = {
    config, configFiles, configPath: loaded.configPath, root: info.root, assets: info.assets, projectHash: info.projectHash,
    get symbols() { return symbols ??= JSON.parse(native.records("symbols")); },
    get references() { return references ??= JSON.parse(native.records("references")); },
    get diagnostics() { return diagnostics ??= JSON.parse(native.records("diagnostics")); },
  };
  if (mode === "all" && !options.overlay) recent = new WeakRef(result);
  return result;
}

// 与完整扫描共用发现规则、读盘和摘要，仿真校验无需构造符号或诊断。
export async function scanProjectIdentity(pathOrDirectory: string, options: ScanReadOptions = {}): Promise<Pick<ProjectIndex, "root" | "config" | "configPath" | "projectHash">> {
  const { root, config, configPath, projectHash } = await snapshot(pathOrDirectory, options, "hash");
  return { root, config, configPath, projectHash };
}

export async function scanProjectHash(pathOrDirectory: string, options: ScanReadOptions = {}): Promise<string> {
  return (await scanProjectIdentity(pathOrDirectory, options)).projectHash;
}

export async function scanInheritance(pathOrDirectory: string, options: ScanReadOptions = {}) {
  const { config, configFiles, references, projectHash } = await snapshot(pathOrDirectory, options, "inheritance");
  return { config, configFiles, references, projectHash };
}

export async function readEffective(pathOrDirectory: string, path: string, section?: string) {
  return resolveEffective(await snapshot(pathOrDirectory, {}, "config"), path, section);
}

export function scanProject(pathOrDirectory: string, options: ProjectScanOptions = {}): Promise<ProjectIndex> {
  return snapshot(pathOrDirectory, options, "all");
}
