import { lstat, opendir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { loadProjectConfig } from "./config.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { acquireProjectLock } from "./project-lock.js";

export type ProjectArtifactKind = "plans" | "simulator" | "testPackages";

export interface ProjectArtifactItem {
  readonly kind: ProjectArtifactKind;
  readonly scope: "modRoot" | "legacyConfigRoot";
  readonly path: string;
  readonly absolutePath: string;
  readonly fileCount: number;
  readonly bytes: number;
  readonly removed: boolean;
}

export interface ProjectArtifactCleanupResult {
  readonly root: string;
  readonly dryRun: boolean;
  readonly selectedKinds: readonly ProjectArtifactKind[];
  readonly items: readonly ProjectArtifactItem[];
  readonly skipped: readonly { readonly kind: ProjectArtifactKind; readonly reason: string; readonly sessionIds: readonly string[] }[];
  readonly removedDirectoryCount: number;
  readonly removedFileCount: number;
  readonly removedBytes: number;
}

const ARTIFACT_KINDS = new Set<ProjectArtifactKind>(["plans", "simulator", "testPackages"]);

interface ArtifactTarget {
  readonly kind: ProjectArtifactKind;
  readonly scope: ProjectArtifactItem["scope"];
  readonly root: string;
  readonly path: string;
}

async function directorySummary(path: string): Promise<{ readonly fileCount: number; readonly bytes: number } | undefined> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`受管产物路径不是目录：${path}`);
  let fileCount = 0;
  let bytes = 0;
  const handle = await opendir(path);
  for await (const entry of handle) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      const nested = await directorySummary(child);
      fileCount += nested?.fileCount ?? 0;
      bytes += nested?.bytes ?? 0;
    } else {
      const childInfo = await lstat(child);
      fileCount += 1;
      bytes += childInfo.size;
    }
  }
  return { fileCount, bytes };
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (["ESRCH", "EINVAL"].includes(code)) return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function activeSessionIds(directory: string): Promise<readonly string[]> {
  let handle;
  try {
    handle = await opendir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const active: string[] = [];
  for await (const entry of handle) {
    if (!entry.isFile() || !/^[a-f0-9]{32}\.json$/u.test(entry.name)) continue;
    try {
      const value = JSON.parse(await readFile(join(directory, entry.name), "utf8")) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const record = value as Readonly<Record<string, unknown>>;
      if (typeof record["pid"] === "number" && Number.isInteger(record["pid"]) && processIsRunning(record["pid"])) {
        active.push(entry.name.slice(0, -5));
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return active.sort((left, right) => left.localeCompare(right, "en"));
}

function selectedKinds(input: readonly ProjectArtifactKind[] | undefined): readonly ProjectArtifactKind[] {
  const selected = [...new Set<ProjectArtifactKind>(input ?? ["plans", "simulator", "testPackages"])]
    .sort((left, right) => left.localeCompare(right, "en"));
  if (selected.length === 0 || selected.some((kind) => !ARTIFACT_KINDS.has(kind))) {
    throw new Error("产物清理 kind 必须是 plans、simulator 或 testPackages");
  }
  return selected;
}

export async function cleanupProjectArtifacts(
  pathOrDirectory: string,
  options: { readonly dryRun?: boolean; readonly kinds?: readonly ProjectArtifactKind[] } = {},
): Promise<ProjectArtifactCleanupResult> {
  const loaded = await loadProjectConfig(pathOrDirectory);
  const lock = await acquireProjectLock(loaded.root, "cleanupProjectArtifacts");
  try {
  const kinds = selectedKinds(options.kinds);
  const configRoot = dirname(loaded.configPath);
  const targets: ArtifactTarget[] = [
    { kind: "plans", scope: "modRoot", root: loaded.root, path: ".rwmod/plans" },
    { kind: "simulator", scope: "modRoot", root: loaded.root, path: ".rwmod/simulator/runs" },
    { kind: "simulator", scope: "modRoot", root: loaded.root, path: ".rwmod/simulator/sessions" },
    { kind: "testPackages", scope: "modRoot", root: loaded.root, path: ".release/test" },
  ];
  if (relative(configRoot, loaded.root) !== "") {
    targets.push(
      { kind: "simulator", scope: "legacyConfigRoot", root: configRoot, path: ".rwmod/simulator/runs" },
      { kind: "simulator", scope: "legacyConfigRoot", root: configRoot, path: ".rwmod/simulator/sessions" },
    );
  }

  const selectedTargets = targets.filter((target) => kinds.includes(target.kind));
  const simulatorTargets = selectedTargets.filter((target) => target.kind === "simulator");
  const active = [...new Set((await Promise.all(simulatorTargets
    .filter((target) => target.path.endsWith("/sessions"))
    .map(async (target) => activeSessionIds(await resolveWritableInsideRoot(target.root, target.path)))))
    .flat())].sort((left, right) => left.localeCompare(right, "en"));
  const skipped = active.length === 0 || !kinds.includes("simulator")
    ? []
    : [{ kind: "simulator" as const, reason: "存在活动仿真会话，未清理任何仿真产物", sessionIds: active }];

  const items: ProjectArtifactItem[] = [];
  for (const target of selectedTargets) {
    if (target.kind === "simulator" && active.length > 0) continue;
    const absolutePath = await resolveWritableInsideRoot(target.root, target.path);
    const summary = await directorySummary(absolutePath);
    if (summary === undefined) continue;
    if (options.dryRun !== true) await rm(absolutePath, { recursive: true, force: true });
    items.push({
      kind: target.kind,
      scope: target.scope,
      path: target.path,
      absolutePath,
      ...summary,
      removed: options.dryRun !== true,
    });
  }
    return {
      root: loaded.root,
      dryRun: options.dryRun === true,
      selectedKinds: kinds,
      items,
      skipped,
      removedDirectoryCount: items.filter((item) => item.removed).length,
      removedFileCount: items.filter((item) => item.removed).reduce((total, item) => total + item.fileCount, 0),
      removedBytes: items.filter((item) => item.removed).reduce((total, item) => total + item.bytes, 0),
    };
  } finally {
    await lock.release();
  }
}
