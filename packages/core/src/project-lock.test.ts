import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyChangePlan,
  createChangePlan,
  createDefaultProjectConfig,
  createHistorySnapshot,
  prepareChangePlan,
  recoverHistoryTransaction,
  scanProject,
} from "./index.js";
import { acquireProjectLock, PROJECT_WRITE_LOCK_PATH, withProjectLock } from "./project-lock.js";

const temporaryRoots: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("项目写事务锁", () => {
  it("拒绝活动锁并在异常后清理锁文件", async () => {
    const root = await temporaryDirectory("rwmod-project-lock-");
    const lockPath = join(root, ...PROJECT_WRITE_LOCK_PATH.split("/"));
    const first = await acquireProjectLock(root, "first");
    await expect(acquireProjectLock(root, "second")).rejects.toThrow(/项目写事务锁已被占用.*second/u);
    await first.release();
    expect(await exists(lockPath)).toBe(false);

    await expect(withProjectLock(root, "failure", async () => {
      throw new Error("回调失败");
    })).rejects.toThrow("回调失败");
    expect(await exists(lockPath)).toBe(false);
    const recovered = await acquireProjectLock(root, "recovered");
    await recovered.release();
  });

  it("预检只生成候选差异，恢复部分替换且拒绝覆盖外部改写", async () => {
    const root = await temporaryDirectory("rwmod-project-recovery-");
    await writeFile(join(root, "rwmod.config.json"), JSON.stringify(createDefaultProjectConfig("recovery")));
    const initial = "[core]\nname:Tank\n";
    await writeFile(join(root, "a.ini"), initial);
    await writeFile(join(root, "b.ini"), initial.replace("Tank", "Second"));
    const before = await scanProject(root);
    const plan = await prepareChangePlan(before, { intent: "预演", operations: [
      { kind: "insertComment", path: "a.ini", beforeText: "[core]", comment: "新注释", occurrence: 1 },
    ] });
    expect(plan.metadata["preflight"]).toMatchObject({ ok: true, changedPaths: ["a.ini"] });
    expect(await readFile(join(root, "a.ini"), "utf8")).toBe(initial);
    expect(await exists(join(root, ".rwmod", "history"))).toBe(false);
    const updated = new TextEncoder().encode(`# 改动\n${initial}`);
    const snapshot = await createHistorySnapshot(root, ["a.ini", "b.ini"], {
      kind: "change", projectId: before.config.projectId, projectHash: before.projectHash, intent: "模拟中断",
      staged: new Map([["a.ini", updated], ["b.ini", updated]]),
    });
    await writeFile(join(root, "a.ini"), updated);
    await writeFile(join(root, "b.ini"), "外部修改");
    await expect(recoverHistoryTransaction(root, snapshot.transactionId)).rejects.toThrow("外部改写");
    expect(await readFile(join(root, "b.ini"), "utf8")).toBe("外部修改");
    await writeFile(join(root, "b.ini"), initial.replace("Tank", "Second"));
    expect(await recoverHistoryTransaction(root, snapshot.transactionId)).toMatchObject({ phase: "rolledBack", projectHash: before.projectHash });
    expect(await recoverHistoryTransaction(root, snapshot.transactionId)).toMatchObject({ phase: "rolledBack", projectHash: before.projectHash });
    expect(await readFile(join(root, "a.ini"), "utf8")).toBe(initial);
  });

  it("两个同基线变更计划并发时至少一个失败", async () => {
    const root = await temporaryDirectory("rwmod-project-lock-plan-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify({ ...createDefaultProjectConfig("project-lock-plan"), permissions: { write: true } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(root, "unit.ini"), "[core]\nname:Unit\n", "utf8");

    const before = await scanProject(root);
    const first = createChangePlan(before, {
      intent: "并发锁测试一",
      operations: [{ kind: "insertComment", path: "unit.ini", beforeText: "[core]", comment: "first", occurrence: 1 }],
    });
    const second = createChangePlan(before, {
      intent: "并发锁测试二",
      operations: [{ kind: "insertComment", path: "unit.ini", beforeText: "[core]", comment: "second", occurrence: 1 }],
    });

    const results = await Promise.allSettled([
      applyChangePlan(root, first),
      applyChangePlan(root, second),
    ]);
    const successes = results.filter((result) => result.status === "fulfilled" && result.value.applied);
    const failures = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(failures.length + results.filter((result) => result.status === "fulfilled" && !result.value.applied).length)
      .toBe(1);
    expect((await readFile(join(root, "unit.ini"), "utf8")).match(/^# (first|second)$/gmu)).toHaveLength(1);
    expect(await exists(join(root, ...PROJECT_WRITE_LOCK_PATH.split("/")))).toBe(false);
  });
});
