import { opendir, readFile, realpath } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { parseRwmod, type SectionNode } from "@rwmod/parser";
import { canonicalJson, sha256, type ProjectConfig, ProjectConfigSchema, type Diagnostic, type JsonValue } from "@rwmod/schema";
import { analyzeProject, fileInheritance, hasMapCompanion } from "./analysis.js";
import { parseAssetVisualMetadata } from "./asset-visual.js";
import { loadProjectConfig } from "./config.js";
import { createDiagnostic } from "./diagnostics.js";
import { resolveEffective } from "./effective.js";
import { includedByRules } from "./pack.js";
import { pathKey } from "./paths.js";
import type { IndexedAsset, IndexedConfigFile, ProjectIndex, ScanOptions } from "./types.js";

export function indexedProjectHash(config: ProjectConfig, files: { path: string; hash: string }[]) {
  return sha256(canonicalJson({ config: JSON.parse(JSON.stringify(config)) as JsonValue, files }));
}

const EXCLUDED_DIRECTORIES = new Set([".git", ".hg", ".svn", ".rwmod", ".codegraph", ".codegraph-rwmod", ".codegraph-rwmod-wsl", "node_modules"]);
const NAMED_SECTION_PREFIXES = [
  "action_", "hiddenaction_", "turret_", "projectile_", "effect_", "animation_",
  "attachment_", "decal_", "resource_", "global_resource_", "leg_", "arm_",
];

interface DiscoveredFile {
  readonly absolutePath: string;
  readonly path: string;
  readonly kind: "config" | "asset";
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

function inside(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === "" || (!relativePath.startsWith("..\\") && !relativePath.startsWith("../") && relativePath !== "..");
}

async function discoverFiles(
  root: string,
  configExtensions: ReadonlySet<string>,
  assetExtensions: ReadonlySet<string>,
  include: readonly string[],
  exclude: readonly string[],
  projectId: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly files: readonly DiscoveredFile[]; readonly diagnostics: readonly Diagnostic[] }> {
  const rootReal = await realpath(root);
  const files: DiscoveredFile[] = [];
  const diagnostics: Diagnostic[] = [];

  async function walk(directory: string): Promise<void> {
    signal?.throwIfAborted();
    const handle = await opendir(directory);
    const entries = [];
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));

    for (const entry of entries) {
      signal?.throwIfAborted();
      const absolutePath = join(directory, entry.name);
      const projectPath = relativePosix(rootReal, absolutePath);
      if (entry.isSymbolicLink()) {
        let target = "";
        try {
          target = await realpath(absolutePath);
        } catch {
          diagnostics.push(
            createDiagnostic({
              projectId,
              code: "RWMOD_SYMLINK_BROKEN",
              category: "security",
              severity: "error",
              message: `符号链接目标不存在：${projectPath}`,
              path: projectPath,
            }),
          );
          continue;
        }
        diagnostics.push(
          createDiagnostic({
            projectId,
            code: inside(rootReal, target) ? "RWMOD_SYMLINK_IGNORED" : "RWMOD_SYMLINK_ESCAPE",
            category: "security",
            severity: inside(rootReal, target) ? "warning" : "error",
            message: inside(rootReal, target)
              ? `为防止循环与别名，扫描忽略符号链接：${projectPath}`
              : `符号链接越过模组根目录：${projectPath}`,
            path: projectPath,
          }),
        );
        continue;
      }
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name.toLocaleLowerCase("en"))) await walk(absolutePath);
        continue;
      }
      if (!entry.isFile() || entry.name.toLocaleLowerCase("en").endsWith(".bak")) continue;
      if (!includedByRules(projectPath, include, exclude)) continue;
      const extension = extname(entry.name).toLocaleLowerCase("en");
      const kind = configExtensions.has(extension)
        ? "config"
        : assetExtensions.has(extension)
          ? "asset"
          : undefined;
      if (kind === undefined) continue;
      files.push({ absolutePath, path: projectPath, kind });
    }
  }

  await walk(rootReal);
  return {
    files: files.sort((left, right) => left.path.localeCompare(right.path, "en")),
    diagnostics,
  };
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      output[index] = await mapper(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return output;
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

async function readInputs(pathOrDirectory: string, options: ProjectScanOptions, mode: "all" | "hash" | "inheritance" | "config" = "all") {
  const { metrics } = options;
  if (metrics) metrics.scans++;
  const current = await loadProjectConfig(pathOrDirectory, { allowMissing: true, searchParents: options.searchParents ?? true });
  const configContent = options.overlay?.get("rwmod.config.json");
  const loaded = configContent === undefined || configContent === null ? current : {
    ...current, config: ProjectConfigSchema.parse(JSON.parse(new TextDecoder().decode(configContent))),
  };
  const root = await realpath(options.sourceRoot ?? loaded.root);
  const configExtensions = new Set(
    [...loaded.config.configExtensions, ...loaded.config.customExtensions].map((extension) =>
      extension.toLocaleLowerCase("en"),
    ),
  );
  const assetExtensions = new Set(
    mode === "config" ? [] : loaded.config.assetExtensions.map((extension) => extension.toLocaleLowerCase("en")),
  );
  const discovered = await discoverFiles(
    root,
    configExtensions,
    assetExtensions,
    loaded.config.packing.include,
    loaded.config.packing.exclude,
    loaded.config.projectId,
    options.signal,
  );
  const files = new Map(discovered.files.map((file) => [file.path, file]));
  for (const [path, content] of options.overlay ?? []) {
    if (content === null) { files.delete(path); continue; }
    if (path.split("/").slice(0, -1).some(dir => EXCLUDED_DIRECTORIES.has(dir.toLowerCase())) ||
        !includedByRules(path, loaded.config.packing.include, loaded.config.packing.exclude)) continue;
    const extension = extname(path).toLocaleLowerCase("en");
    const kind = configExtensions.has(extension) ? "config" : assetExtensions.has(extension) ? "asset" : undefined;
    if (kind !== undefined) files.set(path, { path, absolutePath: resolve(root, path), kind });
  }
  const prior = mode === "all" ? recent?.deref() : undefined;
  const baseline = options.baseline ?? (prior?.root === root ? prior : undefined);
  const cachedAssets = new Map(baseline?.assets.map(asset => [asset.path, asset]));
  const empty = Buffer.alloc(0);
  const indexed = await mapLimited([...files.values()].sort((left, right) => left.path.localeCompare(right.path, "en")), 16, async (file) => {
    options.signal?.throwIfAborted();
    const overlay = options.overlay?.get(file.path);
    const content = overlay ? Buffer.from(overlay) : await readFile(file.absolutePath);
    if (metrics && !overlay) metrics.bytesRead += content.byteLength;
    const contentHash = sha256(content);
    // 素材解析完头信息即可释放原字节，避免整批素材与解析后的配置同时驻留。
    const cached = file.kind === "asset" && mode === "all" ? cachedAssets.get(file.path) : undefined;
    const reuse = cached?.contentHash === contentHash;
    if (metrics && reuse) metrics.reusedAssets++;
    const visual = file.kind !== "asset" || mode !== "all" ? undefined
      : reuse ? cached.visual : parseAssetVisualMetadata(content);
    return { file, contentHash, size: content.byteLength, visual, content: file.kind === "config" && mode !== "hash" ? content : empty };
  });

  const projectHash = indexedProjectHash(loaded.config, indexed.map(item => ({ path: item.file.path, hash: item.contentHash })));
  return { root, loaded, indexed, projectHash, discovered, baseline };
}

// 与完整扫描共用发现规则、读盘和摘要，仿真校验无需构造符号或诊断。
export async function scanProjectIdentity(pathOrDirectory: string, options: ScanReadOptions = {}): Promise<Pick<ProjectIndex, "root" | "config" | "configPath" | "projectHash">> {
  const { root, loaded, projectHash } = await readInputs(pathOrDirectory, options, "hash");
  return { root, config: loaded.config, configPath: loaded.configPath, projectHash };
}

export async function scanProjectHash(pathOrDirectory: string, options: ScanReadOptions = {}): Promise<string> {
  return (await scanProjectIdentity(pathOrDirectory, options)).projectHash;
}

/** 仅展开配置文件继承，跳过不参与有效值计算的全项目诊断与素材引用。 */
async function inheritanceSnapshot(pathOrDirectory: string, mode: "config" | "inheritance", options: ScanReadOptions = {}) {
  const { loaded, indexed, projectHash } = await readInputs(pathOrDirectory, options, mode);
  const configFiles = indexed.filter(item => item.file.kind === "config").map(({ file, content, contentHash }) => ({
    path: file.path, absolutePath: file.absolutePath, contentHash, size: content.length, document: parseRwmod(content),
  }));
  const config = loaded.config;
  return { config, configFiles, references: fileInheritance(config, configFiles), projectHash };
}

export async function scanInheritance(pathOrDirectory: string, options?: ScanReadOptions) {
  return inheritanceSnapshot(pathOrDirectory, "inheritance", options);
}

export async function readEffective(pathOrDirectory: string, path: string, section?: string) {
  return resolveEffective(await inheritanceSnapshot(pathOrDirectory, "config"), path, section);
}

// 仅借用最近一次真实扫描。候选变更不会替换磁盘快照，且每次仍按实际字节重新校验。
let recent: WeakRef<ProjectIndex> | undefined;
const scans = new WeakMap<readonly IndexedConfigFile[], { hash: string; companions: string; analysis: ReturnType<typeof analyzeProject> }>();

export async function scanProject(pathOrDirectory: string, options: ProjectScanOptions = {}): Promise<ProjectIndex> {
  const { root, loaded, indexed, projectHash, discovered, baseline } = await readInputs(pathOrDirectory, options);
  const configFiles: IndexedConfigFile[] = [];
  const assets: IndexedAsset[] = [];
  const diagnostics: Diagnostic[] = [...discovered.diagnostics];
  const emptySections: { readonly path: string; readonly node: SectionNode; readonly duplicate: boolean }[] = [];
  const casePaths = new Map<string, string>();

  const cachedConfigs = new Map(baseline?.configFiles.map((file) => [file.path, file]));
  for (const item of indexed) {
    const prior = casePaths.get(pathKey(item.file.path));
    if (prior !== undefined && prior !== item.file.path) {
      diagnostics.push(
        createDiagnostic({
          projectId: loaded.config.projectId,
          code: "RWMOD_PATH_CASE_COLLISION",
          category: "compatibility",
          severity: "error",
          message: `路径仅大小写不同，在部分平台会冲突：${prior} 与 ${item.file.path}`,
          path: item.file.path,
        }),
      );
    } else {
      casePaths.set(pathKey(item.file.path), item.file.path);
    }

    if (item.file.kind === "asset") {
      const { visual } = item;
      assets.push({
        path: item.file.path,
        absolutePath: item.file.absolutePath,
        contentHash: item.contentHash,
        size: item.size,
        ...(visual === undefined ? {} : { visual }),
      });
      continue;
    }
    const cached = cachedConfigs.get(item.file.path);
    const reuse = cached?.contentHash === item.contentHash;
    if (options.metrics && reuse) options.metrics.reusedConfigs++;
    const document = reuse ? cached.document : parseRwmod(item.content);
    configFiles.push({
      path: item.file.path,
      absolutePath: item.file.absolutePath,
      contentHash: item.contentHash,
      size: item.content.byteLength,
      document,
    });
    for (const issue of document.issues) {
      diagnostics.push(
        createDiagnostic({
          projectId: loaded.config.projectId,
          code: issue.code,
          category: "syntax",
          severity: issue.severity,
          message: issue.message,
          path: item.file.path,
          range: issue.range,
          details: { line: issue.line },
        }),
      );
    }
    const seenSections = new Set<string>();
    const nodes = document.nodes;
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]!;
      if (node.kind !== "section") continue;
      const lowerName = node.name.toLocaleLowerCase("en");
      const duplicate = seenSections.has(lowerName);
      seenSections.add(lowerName);
      if (!NAMED_SECTION_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) continue;
      let nonBlank = false;
      for (let cursor = index + 1; cursor < nodes.length; cursor += 1) {
        const candidate = nodes[cursor]!;
        if (candidate.kind === "section") break;
        if (candidate.kind !== "blank") {
          nonBlank = true;
          break;
        }
      }
      if (!nonBlank) emptySections.push({ path: item.file.path, node, duplicate });
    }
    const propertiesBySection = new Map<string, Set<string>>();
    for (const node of document.nodes) {
      if (node.kind !== "property" || node.section === undefined) continue;
      const section = node.section.toLocaleLowerCase("en");
      const keys = propertiesBySection.get(section) ?? new Set<string>();
      keys.add(node.key.toLocaleLowerCase("en"));
      propertiesBySection.set(section, keys);
    }
    for (const [section, keys] of propertiesBySection) {
      if (
        !section.startsWith("hiddenaction_") ||
        !keys.has("addactioncooldowntime") ||
        keys.has("addactioncooldownapplytoactions") ||
        (!keys.has("autotrigger") && !keys.has("autotriggeronevent"))
      ) continue;
      const sectionNode = document.nodes.find(
        (node) => node.kind === "section" && node.name.toLocaleLowerCase("en") === section,
      );
      const displaySection = sectionNode?.kind === "section" ? sectionNode.name : section;
      diagnostics.push(createDiagnostic({
        projectId: loaded.config.projectId,
        code: "RWMOD_AUTOTRIGGER_ACTION_COOLDOWN",
        category: "type",
        severity: "error",
        engineFatal: false,
        message: `[${displaySection}] 的自动触发不能用 addActionCooldownTime 节流；请检查 [core] autoTriggerCooldownTime`,
        path: item.file.path,
        ...(sectionNode?.kind === "section" ? { range: sectionNode.range } : {}),
        details: { section: displaySection },
      }));
    }
  }

  configFiles.sort((left, right) => left.path.localeCompare(right.path, "en"));
  assets.sort((left, right) => left.path.localeCompare(right.path, "en"));
  const orphans = options.includeOrphanAssetDiagnostics ?? true;
  const previous = baseline && scans.get(baseline.configFiles);
  // 地图伴图是否孤立取决于配置与素材集合之外的 TMX 文件。
  const companions = orphans ? JSON.stringify(assets.filter(hasMapCompanion).map(asset => asset.path)) : "";
  const reuse = previous?.hash === projectHash && previous.companions === companions;
  const analysis = reuse ? previous.analysis : analyzeProject(loaded.config, configFiles, assets, orphans, previous?.analysis);
  scans.set(configFiles, { hash: projectHash, companions, analysis });
  diagnostics.push(...analysis.diagnostics);
  const effectiveIndex = { config: loaded.config, configFiles, references: analysis.references };
  for (const empty of emptySections) {
    if (!empty.duplicate && resolveEffective(effectiveIndex, empty.path, empty.node.name).properties.length > 0) continue;
    diagnostics.push(createDiagnostic({
      projectId: loaded.config.projectId,
      code: "RWMOD_EMPTY_SECTION",
      category: "syntax",
      severity: empty.duplicate ? "info" : "warning",
      engineFatal: false,
      message: empty.duplicate
        ? `命名节 [${empty.node.name}] 是无效但无害的重复空节`
        : `命名节 [${empty.node.name}] 为空，原版引擎可加载但该占位当前无实现`,
      path: empty.path,
      range: empty.node.range,
      details: {
        line: empty.node.line,
        section: empty.node.name,
        suggestedOperation: "removeEmptySection",
        engineFatal: false,
      },
    }));
  }



  const result: ProjectIndex = {
    config: loaded.config,
    configPath: loaded.configPath,
    root,
    projectHash,
    configFiles,
    assets,
    symbols: analysis.symbols,
    references: analysis.references,
    diagnostics: diagnostics.sort((left, right) => left.diagnosticId.localeCompare(right.diagnosticId, "en")),
  };
  if (!options.overlay) recent = new WeakRef(result);
  return result;
}
