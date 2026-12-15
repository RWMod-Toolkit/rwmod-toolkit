import { existsSync } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { KnowledgeSnapshot } from "./pipeline.js";
import { ingestSources } from "./pipeline.js";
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

async function latestFileMtime(directory: string): Promise<number> {
  let latest = 0;
  const handle = await opendir(directory);
  for await (const entry of handle) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) latest = Math.max(latest, await latestFileMtime(path));
    else if (entry.isFile()) latest = Math.max(latest, (await stat(path)).mtimeMs);
  }
  return latest;
}

async function databaseNeedsRebuild(paths: OfficialKnowledgePaths): Promise<boolean> {
  const sourceMtime = await latestFileMtime(paths.rwmodCodeTableDirectory);
  try {
    const databaseStats = await stat(paths.databasePath);
    if (databaseStats.mtimeMs < sourceMtime) return true;
    const database = new DatabaseSync(paths.databasePath, { readOnly: true });
    try {
      const version = database.prepare("PRAGMA user_version").get() as Readonly<Record<string, unknown>>;
      return version["user_version"] !== 2;
    } finally {
      database.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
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
  if (!(await databaseNeedsRebuild(paths))) return paths.databasePath;

  let pending = pendingBuilds.get(paths.databasePath);
  if (pending === undefined) {
    pending = (async () => {
      const snapshot = await readOfficialKnowledgeSnapshot(options);
      await buildKnowledgeDatabase(snapshot, paths.databasePath);
    })();
    pendingBuilds.set(paths.databasePath, pending);
    void pending.finally(() => {
      if (pendingBuilds.get(paths.databasePath) === pending) pendingBuilds.delete(paths.databasePath);
    }).catch(() => undefined);
  }
  await pending;
  return paths.databasePath;
}
