import { randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ProjectConfigSchema, SCHEMA_VERSION, canonicalJson, sha256, type JsonValue } from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";
import { normalizeMutableProjectPath, normalizeRelativePath, resolveWritableInsideRoot } from "./paths.js";

const HISTORY_DIRECTORY = ".rwmod/history";
const TRANSACTION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
const PROJECT_CONFIG_PATH = "rwmod.config.json";

export interface HistoryEntry {
  readonly path: string;
  readonly existed: boolean;
  readonly contentHash?: string;
  readonly backupPath?: string;
  readonly afterContentHash?: string | null;
}

export interface HistoryManifest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly transactionId: string;
  readonly projectId: string;
  readonly kind: "change" | "restore";
  readonly createdAt: string;
  readonly projectHash: string;
  readonly planId?: string;
  readonly planHash?: string;
  readonly phase?: "prepared" | "applied" | "rolledBack";
  readonly afterProjectHash?: string;
  readonly restoredTransactionId?: string;
  readonly intent: string;
  readonly entries: readonly HistoryEntry[];
}

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

function validateTransactionId(transactionId: string): void {
  if (!TRANSACTION_ID_PATTERN.test(transactionId)) {
    throw new Error(`历史事务 ID 无效：${transactionId}`);
  }
}

async function resolveProjectConfigTarget(root: string, projectConfigPath: string): Promise<string> {
  const [rootReal, configReal] = await Promise.all([realpath(root), realpath(projectConfigPath)]);
  const config = ProjectConfigSchema.parse(JSON.parse(await readFile(configReal, "utf8")) as unknown);
  const configuredRoot = await realpath(resolve(dirname(configReal), config.modRoot));
  if (configuredRoot.toLocaleLowerCase("en") !== rootReal.toLocaleLowerCase("en")) {
    throw new Error(`项目配置不属于当前模组根目录：${projectConfigPath}`);
  }
  return configReal;
}

function manifestFromUnknown(value: unknown): HistoryManifest {
  if (typeof value !== "object" || value === null) throw new Error("历史清单必须是对象");
  const record = value as Readonly<Record<string, unknown>>;
  if (
    record["schemaVersion"] !== SCHEMA_VERSION ||
    typeof record["transactionId"] !== "string" ||
    typeof record["projectId"] !== "string" ||
    (record["kind"] !== "change" && record["kind"] !== "restore") ||
    typeof record["createdAt"] !== "string" ||
    typeof record["projectHash"] !== "string" ||
    typeof record["intent"] !== "string" ||
    !Array.isArray(record["entries"])
  ) {
    throw new Error("历史清单字段无效");
  }
  validateTransactionId(record["transactionId"]);
  const entries = record["entries"].map((entry): HistoryEntry => {
    if (typeof entry !== "object" || entry === null) throw new Error("历史条目必须是对象");
    const candidate = entry as Readonly<Record<string, unknown>>;
    if (typeof candidate["path"] !== "string" || typeof candidate["existed"] !== "boolean") {
      throw new Error("历史条目字段无效");
    }
    const path = normalizeMutableProjectPath(candidate["path"], { allowProjectConfig: true });
    const afterContentHash = candidate["afterContentHash"];
    if (afterContentHash !== undefined && afterContentHash !== null &&
      (typeof afterContentHash !== "string" || !/^[0-9a-f]{64}$/u.test(afterContentHash))) {
      throw new Error(`历史条目后哈希无效：${path}`);
    }
    const after = afterContentHash === undefined ? {} : { afterContentHash };
    if (candidate["existed"]) {
      if (typeof candidate["contentHash"] !== "string" || typeof candidate["backupPath"] !== "string") {
        throw new Error(`历史条目缺少备份信息：${path}`);
      }
      return {
        path,
        ...after,
        existed: true,
        contentHash: candidate["contentHash"],
        backupPath: normalizeRelativePath(candidate["backupPath"]),
      };
    }
    return { path, ...after, existed: false };
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    transactionId: record["transactionId"],
    projectId: record["projectId"],
    kind: record["kind"],
    createdAt: record["createdAt"],
    projectHash: record["projectHash"],
    ...(typeof record["planId"] === "string" ? { planId: record["planId"] } : {}),
    ...(typeof record["planHash"] === "string" ? { planHash: record["planHash"] } : {}),
    ...(record["phase"] === "prepared" || record["phase"] === "applied" || record["phase"] === "rolledBack" ? { phase: record["phase"] } : {}),
    ...(typeof record["afterProjectHash"] === "string" ? { afterProjectHash: record["afterProjectHash"] } : {}),
    ...(typeof record["restoredTransactionId"] === "string" ? { restoredTransactionId: record["restoredTransactionId"] } : {}),
    intent: record["intent"],
    entries,
  };
}

async function atomicWrite(path: string, content: Uint8Array, transactionId: string = randomUUID()): Promise<void> {
  const temporary = `${path}.rwmod-tmp-${transactionId}`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, content);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function createHistorySnapshot(
  root: string,
  paths: readonly string[],
  input: {
    readonly projectId: string;
    readonly kind: HistoryManifest["kind"];
    readonly projectHash: string;
    readonly planId?: string;
    readonly planHash?: string;
    readonly staged?: ReadonlyMap<string, Uint8Array | null>;
    readonly expectedBefore?: ReadonlyMap<string, string | null>;
    readonly restoredTransactionId?: string;
    readonly intent: string;
    readonly createdAt?: string;
    readonly allowProjectConfig?: boolean;
    readonly projectConfigPath?: string;
  },
): Promise<HistoryManifest> {
  const transactionId = randomUUID();
  const historyRoot = await resolveWritableInsideRoot(root, HISTORY_DIRECTORY);
  const temporaryDirectory = join(historyRoot, `.tmp-${transactionId}`);
  const transactionDirectory = join(historyRoot, transactionId);
  const normalizedPaths = [...new Set(paths.map((path) =>
    normalizeMutableProjectPath(path, {
      ...(input.allowProjectConfig === undefined ? {} : { allowProjectConfig: input.allowProjectConfig }),
    }),
  ))].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  const entries: HistoryEntry[] = [];
  await mkdir(temporaryDirectory, { recursive: true });
  try {
    for (const path of normalizedPaths) {
      const absolutePath = path.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH
        && input.allowProjectConfig === true
        && input.projectConfigPath !== undefined
        ? await resolveProjectConfigTarget(root, input.projectConfigPath)
        : await resolveWritableInsideRoot(root, path);
      const staged = input.staged?.get(path);
      const after = staged === undefined ? {} : { afterContentHash: staged === null ? null : sha256(staged) };
      let info;
      try {
        info = await lstat(absolutePath);
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          if (input.expectedBefore?.has(path) && input.expectedBefore.get(path) !== null) throw new Error(`事务文件在备份前已消失：${path}`);
          entries.push({ path, ...after, existed: false });
          continue;
        }
        throw error;
      }
      if (!info.isFile()) throw new Error(`历史快照只支持普通文件：${path}`);
      const content = await readFile(absolutePath);
      if (input.expectedBefore?.has(path) && input.expectedBefore.get(path) !== sha256(content)) throw new Error(`事务文件在备份前发生外部改写：${path}`);
      const backupPath = `files/${path}`;
      const backupAbsolute = join(temporaryDirectory, ...backupPath.split("/"));
      await mkdir(dirname(backupAbsolute), { recursive: true });
      await writeFile(backupAbsolute, content);
      entries.push({ path, ...after, existed: true, contentHash: sha256(content), backupPath });
    }
    const manifest: HistoryManifest = {
      schemaVersion: SCHEMA_VERSION,
      transactionId,
      projectId: input.projectId,
      kind: input.kind,
      createdAt: input.createdAt ?? new Date().toISOString(),
      projectHash: input.projectHash,
      ...(input.planId === undefined ? {} : { planId: input.planId }),
      ...(input.planHash === undefined ? {} : { planHash: input.planHash }),
      ...(input.staged === undefined ? {} : { phase: "prepared" as const }),
      ...(input.restoredTransactionId === undefined ? {} : { restoredTransactionId: input.restoredTransactionId }),
      intent: input.intent,
      entries,
    };
    await writeFile(
      join(temporaryDirectory, "manifest.json"),
      `${canonicalJson(asJsonValue(manifest))}\n`,
      "utf8",
    );
    await mkdir(historyRoot, { recursive: true });
    await rename(temporaryDirectory, transactionDirectory);
    return manifest;
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function finishHistoryTransaction(root: string, manifest: HistoryManifest, phase: "applied" | "rolledBack", projectHash: string): Promise<void> {
  validateTransactionId(manifest.transactionId);
  const path = await resolveWritableInsideRoot(root, `${HISTORY_DIRECTORY}/${manifest.transactionId}/manifest.json`);
  const updated = { ...manifest, phase, afterProjectHash: projectHash };
  await atomicWrite(path, new TextEncoder().encode(`${canonicalJson(asJsonValue(updated))}\n`));
}

export async function findAppliedChangeTransaction(project: string, planHash: string, projectHash: string): Promise<{
  transactionId: string; beforeProjectHash: string; afterProjectHash: string;
} | undefined> {
  const loaded = await loadProjectConfig(project);
  const history = await listHistory(loaded.root);
  const restored = new Set(history.filter((entry) => entry.phase === "applied").map((entry) => entry.restoredTransactionId));
  const match = history.find((entry) => entry.kind === "change" && entry.phase === "applied" &&
    entry.planHash === planHash && entry.afterProjectHash === projectHash && !restored.has(entry.transactionId));
  return match === undefined ? undefined : { transactionId: match.transactionId, beforeProjectHash: match.projectHash, afterProjectHash: projectHash };
}

export async function readHistoryManifest(root: string, transactionId: string): Promise<HistoryManifest> {
  validateTransactionId(transactionId);
  const path = await resolveWritableInsideRoot(root, `${HISTORY_DIRECTORY}/${transactionId}/manifest.json`);
  return manifestFromUnknown(JSON.parse(await readFile(path, "utf8")) as unknown);
}

export async function listHistory(root: string): Promise<readonly HistoryManifest[]> {
  const historyRoot = await resolveWritableInsideRoot(root, HISTORY_DIRECTORY);
  let handle;
  try {
    handle = await opendir(historyRoot);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const manifests: HistoryManifest[] = [];
  for await (const entry of handle) {
    if (!entry.isDirectory() || !TRANSACTION_ID_PATTERN.test(entry.name) || entry.name.startsWith(".tmp-")) continue;
    manifests.push(await readHistoryManifest(root, entry.name));
  }
  return manifests.sort((left, right) => {
    const created = right.createdAt.localeCompare(left.createdAt, "en");
    return created === 0 ? right.transactionId.localeCompare(left.transactionId, "en") : created;
  });
}

export async function readHistoryContents(root: string, manifest: HistoryManifest): Promise<ReadonlyMap<string, Uint8Array | null>> {
  const directory = await resolveWritableInsideRoot(root, `${HISTORY_DIRECTORY}/${manifest.transactionId}`);
  const contents = new Map<string, Uint8Array | null>();
  for (const entry of manifest.entries) {
    if (!entry.existed) { contents.set(entry.path, null); continue; }
    if (entry.backupPath === undefined || entry.contentHash === undefined) throw new Error(`历史条目缺少备份：${entry.path}`);
    const backupPath = normalizeRelativePath(entry.backupPath);
    if (!backupPath.startsWith("files/")) throw new Error(`历史备份路径无效：${entry.backupPath}`);
    const backup = await resolveWritableInsideRoot(directory, backupPath);
    const content = await readFile(backup);
    if (sha256(content) !== entry.contentHash) throw new Error(`历史备份校验和不匹配：${entry.path}`);
    contents.set(entry.path, content);
  }
  return contents;
}

async function verifyRecoveryTarget(entry: HistoryEntry, target: string): Promise<void> {
  let observed: string | null = null;
  try { observed = sha256(await readFile(target)); }
  catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  const original = entry.contentHash ?? null;
  if (entry.afterContentHash === undefined || (observed !== original && observed !== entry.afterContentHash)) {
    throw new Error(`历史恢复检测到外部改写：${entry.path}；当前=${observed}，事务前=${original}，事务后=${entry.afterContentHash}`);
  }
}

export async function restoreHistoryEntries(
  root: string,
  manifest: HistoryManifest,
  options: { readonly allowProjectConfig?: boolean; readonly projectConfigPath?: string; readonly verifyAfter?: boolean } = {},
): Promise<void> {
  validateTransactionId(manifest.transactionId);
  const entries = [...manifest.entries]
    .map((entry) => ({
      ...entry,
      path: normalizeMutableProjectPath(entry.path, {
        ...(options.allowProjectConfig === undefined ? {} : { allowProjectConfig: options.allowProjectConfig }),
      }),
    }))
    .sort((left, right) => left.path.localeCompare(right.path, "en"));
  const contents = await readHistoryContents(root, manifest);
  const prepared = await Promise.all(entries.map(async (entry) => {
    const target = entry.path.toLocaleLowerCase("en") === PROJECT_CONFIG_PATH
      && options.allowProjectConfig === true
      && options.projectConfigPath !== undefined
      ? await resolveProjectConfigTarget(root, options.projectConfigPath)
      : await resolveWritableInsideRoot(root, entry.path);
    if (options.verifyAfter) await verifyRecoveryTarget(entry, target);
    const content = contents.get(entry.path);
    if (content === undefined) throw new Error(`缺少历史内容：${entry.path}`);
    return { entry, target, content };
  }));
  for (const entry of prepared) {
    if (options.verifyAfter) await verifyRecoveryTarget(entry.entry, entry.target);
    if (entry.content === null) await rm(entry.target, { force: true });
    else await atomicWrite(entry.target, entry.content, manifest.transactionId);
    if (options.verifyAfter) await rm(`${entry.target}.rwmod-tmp-${manifest.transactionId}`, { force: true });
  }
}
