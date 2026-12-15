import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultProjectConfig } from "./config.js";
import { applyChangePlan, createChangePlan, restoreHistoryTransaction } from "./change.js";
import { scanProject } from "./scan.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rwmod-config-move-"));
  roots.push(root);
  await mkdir(join(root, "templates"), { recursive: true });
  await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify({
    ...createDefaultProjectConfig("config-move-test"),
    permissions: { write: true },
  }, null, 2)}\n`, "utf8");
  await writeFile(join(root, "shared.template"), "[core]\nmaxHp:100\n", "utf8");
  await writeFile(join(root, "base.template"), "[core]\ncopyFrom:shared.template\n", "utf8");
  await writeFile(join(root, "unit.ini"), "[core]\nname:unit\ncopyFrom:base.template\n", "utf8");
  return root;
}

describe("受管 RWMod 源码搬迁", () => {
  it("更新继承引用并保持有效属性，历史可恢复", async () => {
    const root = await fixture();
    const before = await scanProject(root);
    const source = before.configFiles.find((file) => file.path === "base.template");
    expect(source).toBeDefined();
    const plan = createChangePlan(before, {
      intent: "整理模板目录",
      operations: [{
        kind: "moveConfigFile",
        from: "base.template",
        to: "templates/base.template",
        expectedHash: source!.contentHash,
        updateReferences: true,
      }],
    });
    const result = await applyChangePlan(root, plan);
    expect(result.applied).toBe(true);
    expect((await readFile(join(root, "unit.ini"), "utf8"))).toContain("copyFrom:templates/base.template");
    expect((await readFile(join(root, "templates", "base.template"), "utf8"))).toContain("copyFrom:../shared.template");
    await expect(stat(join(root, "base.template"))).rejects.toMatchObject({ code: "ENOENT" });
    const restored = await restoreHistoryTransaction(root, result.transactionId);
    expect(restored.restoredTransactionId).toBe(result.transactionId);
    expect(await readFile(join(root, "base.template"), "utf8")).toContain("copyFrom:shared.template");
  });

  it("有继承引用时拒绝关闭引用更新", async () => {
    const root = await fixture();
    const before = await scanProject(root);
    const source = before.configFiles.find((file) => file.path === "base.template");
    const plan = createChangePlan(before, {
      intent: "拒绝断链搬迁",
      operations: [{
        kind: "moveConfigFile",
        from: "base.template",
        to: "templates/base.template",
        expectedHash: source!.contentHash,
        updateReferences: false,
      }],
    });
    await expect(applyChangePlan(root, plan)).rejects.toThrow("不能关闭引用更新");
  });
});
