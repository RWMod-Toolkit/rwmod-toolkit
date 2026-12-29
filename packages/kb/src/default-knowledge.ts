import { existsSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { KnowledgeSnapshot } from "./pipeline.js";
import { hashSourcePath, ingestSources } from "./pipeline.js";
import { buildKnowledgeDatabase } from "./sqlite.js";

const KNOWLEDGE_ROOT_ENV = "RWMOD_KNOWLEDGE_ROOT";
const KNOWLEDGE_DATABASE_ENV = "RWMOD_KNOWLEDGE_DATABASE";

export interface OfficialKnowledgePaths {
  readonly rootDirectory: string;
  readonly rwmodCodeTableDirectory: string;
  readonly dataManifestPath: string;
  readonly databasePath: string;
}

export interface OfficialKnowledgePathOptions {
  readonly rootDirectory?: string;
  readonly databasePath?: string;
  readonly startDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

function hasSuperCodeTable(directory: string): boolean {
  return existsSync(join(directory, "rustedwarfare-rwmod", "DataBaseManifest.json"));
}

function ancestors(startDirectory: string): readonly string[] {
  const directories: string[] = [];
  let current = resolve(startDirectory);
  const root = parse(current).root;
  while (true) {
    directories.push(current);
    if (current === root) return directories;
    current = dirname(current);
  }
}

function discoverKnowledgeRoot(startDirectories: readonly string[]): string | undefined {
  const visited = new Set<string>();
  for (const startDirectory of startDirectories) {
    for (const directory of ancestors(startDirectory)) {
      for (const candidate of [directory, join(directory, "knowledge")]) {
        const resolved = resolve(candidate);
        if (visited.has(resolved)) continue;
        visited.add(resolved);
        if (hasSuperCodeTable(resolved)) return resolved;
      }
    }
  }
  return undefined;
}

export function resolveOfficialKnowledgePaths(
  options: OfficialKnowledgePathOptions = {},
): OfficialKnowledgePaths {
  const environment = options.environment ?? process.env;
  const configuredRoot = options.rootDirectory ?? environment[KNOWLEDGE_ROOT_ENV];
  const rootDirectory = configuredRoot === undefined
    ? discoverKnowledgeRoot([
        options.startDirectory ?? process.cwd(),
        process.cwd(),
        import.meta.dirname,
      ])
    : resolve(configuredRoot);

  if (rootDirectory === undefined || !hasSuperCodeTable(rootDirectory)) {
    const requested = configuredRoot === undefined ? "自动发现路径" : resolve(configuredRoot);
    throw new Error(
      `未找到官方 RWMod 知识仓库（${requested}）。请初始化 knowledge 子模块，或设置 ${KNOWLEDGE_ROOT_ENV}。`,
    );
  }

  return {
    rootDirectory,
    rwmodCodeTableDirectory: join(rootDirectory, "rustedwarfare-rwmod"),
    dataManifestPath: join(rootDirectory, "rustedwarfare-rwmod", "DataBaseManifest.json"),
    databasePath: resolve(
      options.databasePath ?? environment[KNOWLEDGE_DATABASE_ENV] ?? join(rootDirectory, "rwmod.db"),
    ),
  };
}

const pendingBuilds = new Map<string, Promise<void>>();

async function databaseNeedsRebuild(paths: OfficialKnowledgePaths): Promise<boolean> {
  if (!existsSync(paths.databasePath)) return true;
  // 保留时间戳的覆盖、删除和切换同名库都可能绕过最新修改时间检查。
  const hash = await hashSourcePath(paths.rwmodCodeTableDirectory);
  const db = new DatabaseSync(paths.databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (db.prepare("PRAGMA application_id").get()?.["application_id"] !== 1_381_453_135)
      throw new Error("拒绝自动覆盖其他应用的数据库：" + paths.databasePath);
    if (db.prepare("PRAGMA user_version").get()?.["user_version"] !== 2) return true;
    const sources = db.prepare("SELECT source_id, content_hash FROM sources").all();
    if (sources.length !== 1 || sources[0]?.["source_id"] !== "rustedwarfare-rwmod")
      throw new Error("该路径已有独立知识库，请通过 --database 查询或另选官方索引路径");
    return sources[0]["content_hash"] !== hash;
  } finally { db.close(); }
}

export async function readOfficialKnowledgeSnapshot(
  options: OfficialKnowledgePathOptions = {},
): Promise<KnowledgeSnapshot> {
  const paths = resolveOfficialKnowledgePaths(options);
  return ingestSources([{
    sourceId: "rustedwarfare-rwmod",
    kind: "rwmodCodeTable",
    title: "Rust Warfare RWMod 超级整合代码表",
    path: paths.rwmodCodeTableDirectory,
    location: "https://github.com/RWMod-Toolkit/rwmod-knowledge-base/tree/main/rustedwarfare-rwmod",
    license: "Apache-2.0",
    redistribution: "allowed",
    gameVersions: [{ version: "1.15", channel: "stable" }],
    trust: "semantic",
  }]);
}

export async function ensureOfficialKnowledgeDatabase(
  options: OfficialKnowledgePathOptions = {},
): Promise<string> {
  const paths = resolveOfficialKnowledgePaths(options);
  const key = JSON.stringify([paths.databasePath, paths.rootDirectory]);
  let pending = pendingBuilds.get(key);
  if (!pending) {
    pending = (async () => {
      if (!(await databaseNeedsRebuild(paths))) return;
      const snapshot = await readOfficialKnowledgeSnapshot(paths);
      if (snapshot.sources[0]?.contentHash !== await hashSourcePath(paths.rwmodCodeTableDirectory))
        throw new Error("构建时知识来源发生变化，请重试");
      await buildKnowledgeDatabase(snapshot, paths.databasePath);
    })().finally(() => pendingBuilds.delete(key));
    pendingBuilds.set(key, pending);
  }
  await pending;
  return paths.databasePath;
}
