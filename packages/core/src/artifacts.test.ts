import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupProjectArtifacts } from "./artifacts.js";
import { createDefaultProjectConfig } from "./config.js";

const temporaryRoots: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

describe("模组受管产物清理", () => {
  it("预览并清理当前及迁移前产物，同时保留历史和正式包", async () => {
    const root = await temporaryDirectory("rwmod-artifact-cleanup-");
    const modRoot = join(root, "mod");
    const config = { ...createDefaultProjectConfig("artifact-cleanup-test"), modRoot: "mod" };
    await mkdir(modRoot, { recursive: true });
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const files = [
      join(modRoot, ".rwmod", "plans", "plan.json"),
      join(modRoot, ".rwmod", "simulator", "runs", "run.json"),
      join(modRoot, ".rwmod", "simulator", "sessions", "invalid.json"),
      join(modRoot, ".release", "test", "test.zip"),
      join(root, ".rwmod", "simulator", "runs", "legacy.log"),
      join(root, ".rwmod", "simulator", "sessions", "legacy.json"),
    ];
    for (const path of files) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "artifact", "utf8");
    }
    const history = join(modRoot, ".rwmod", "history", "transaction", "manifest.json");
    const release = join(modRoot, ".release", "zip", "official.zip");
    await mkdir(dirname(history), { recursive: true });
    await mkdir(dirname(release), { recursive: true });
    await writeFile(history, "history", "utf8");
    await writeFile(release, "release", "utf8");

    const preview = await cleanupProjectArtifacts(root, { dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, removedDirectoryCount: 0, skipped: [] });
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "plans", scope: "modRoot", removed: false }),
      expect.objectContaining({ kind: "simulator", scope: "legacyConfigRoot", removed: false }),
      expect.objectContaining({ kind: "testPackages", scope: "modRoot", removed: false }),
    ]));
    expect(await exists(files[0] ?? "")).toBe(true);

    const cleaned = await cleanupProjectArtifacts(root);
    expect(cleaned.removedDirectoryCount).toBe(6);
    expect(cleaned.removedFileCount).toBe(6);
    for (const path of files) expect(await exists(path)).toBe(false);
    expect(await readFile(history, "utf8")).toBe("history");
    expect(await readFile(release, "utf8")).toBe("release");
  });

  it("检测到活动会话时保留全部仿真产物", async () => {
    const root = await temporaryDirectory("rwmod-artifact-active-session-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("artifact-active-test"), null, 2)}\n`,
      "utf8",
    );
    const sessionId = "a".repeat(32);
    const sessions = join(root, ".rwmod", "simulator", "sessions");
    const runs = join(root, ".rwmod", "simulator", "runs");
    await mkdir(sessions, { recursive: true });
    await mkdir(runs, { recursive: true });
    await writeFile(join(runs, "active.log"), "active", "utf8");
    await writeFile(join(sessions, `${sessionId}.json`), `${JSON.stringify({
      sessionId,
      pid: process.pid,
    })}\n`, "utf8");

    const result = await cleanupProjectArtifacts(root, { kinds: ["simulator"] });
    expect(result).toMatchObject({
      removedDirectoryCount: 0,
      items: [],
      skipped: [{ kind: "simulator", sessionIds: [sessionId] }],
    });
    expect(await readFile(join(runs, "active.log"), "utf8")).toBe("active");
  });
});
