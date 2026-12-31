import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createChangePlan, createDefaultProjectConfig, scanProject } from "@rwmod/core";
import {
  buildKnowledgeDatabase,
  ingestSources,
  type SourceDefinition,
} from "@rwmod/kb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli, type CliStreams } from "./main.js";
import { sha256, SimulatorScenarioRunRecordSchema, SIMULATOR_RUN_RECORD_VERSION } from "@rwmod/schema";
import { cleanupSimulatorRuns, publishRun, writeJsonFile } from "./simulator-runs.js";
import { skillFingerprint } from "./skills.js";

interface CapturedRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function capture(arguments_: readonly string[]): Promise<CapturedRun> {
  let stdout = "";
  let stderr = "";
  const streams: CliStreams = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = await runCli(arguments_, streams);
  return { code, stdout, stderr };
}

function parsedOutput(run: CapturedRun): Readonly<Record<string, unknown>> {
  expect(run.stdout).not.toBe("");
  const value = JSON.parse(run.stdout) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("CLI JSON 输出不是对象");
  }
  return value as Readonly<Record<string, unknown>>;
}

async function writeOfficialCodeTable(root: string): Promise<void> {
  const codeTableRoot = join(root, "rustedwarfare-rwmod");
  const tables = join(codeTableRoot, "tables");
  await mkdir(tables, { recursive: true });
  await Promise.all([
    writeFile(join(codeTableRoot, "DataBaseManifest.json"), `${JSON.stringify({ tables: {
      code: "/tables/code.json",
      chain_inspection: "/tables/chain_inspection.json",
      section: "/tables/section.json",
      value_type: "/tables/value_type.json",
      game_version: "/tables/game_version.json",
    } })}\n`, "utf8"),
    writeFile(join(tables, "code.json"), `${JSON.stringify({ name: "代码", data: [
      { code: "name", translate: "名称", description: "单位名称", type: "string", section: "core", addVersion: 1, removeVersion: -1, demo: "name: test" },
      { code: "maxHp", translate: "生命值", description: "单位生命值", type: "integer", section: "core", addVersion: 1, removeVersion: -1, demo: "maxHp: 100" },
      { code: "transportTargetNow", translate: "立即运输目标", description: "测试禁用属性，实际不应使用。", type: "string", section: "action", addVersion: 1, removeVersion: -1, writePolicy: "forbidden", demo: "transportTargetNow: nearestUnit" },
    ] })}\n`, "utf8"),
    writeFile(join(tables, "section.json"), `${JSON.stringify({
      name: "分区",
      data: [
        { code: "core", translate: "核心", needName: false },
        { code: "action", translate: "动作", needName: true },
      ],
    })}\n`, "utf8"),
    writeFile(join(tables, "value_type.json"), `${JSON.stringify({ name: "值类型", data: [
      { name: "字符串", type: "string" },
      { name: "整数", type: "integer" },
    ] })}\n`, "utf8"),
    writeFile(join(tables, "game_version.json"), `${JSON.stringify({
      name: "版本",
      data: [{ versionName: "1.15", versionNumber: 1 }],
    })}\n`, "utf8"),
    writeFile(join(tables, "chain_inspection.json"), '{"name":"链式检查","data":[]}\n', "utf8"),
  ]);
}

it("离线分页列出模拟器采集，损坏清单不影响其它记录", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "rwmod-captures-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeJsonFile(join(root, "rwmod.config.json"), createDefaultProjectConfig("captures"));
  const list = async (...args: string[]) => parsedOutput(await capture(["sim", "capture-list", "--project", root, "--json", ...args]));
  expect(await list()).toMatchObject({ data: { total: 0 } });
  const screens = join(root, ".rwmod/simulator/screenshots");
  expect(existsSync(screens)).toBe(false);
  const id = "00000000-1111-2222-3333-444444444444";
  await writeJsonFile(join(screens, id, "manifest.json"), { source: "engine", complete: true, triggerTick: 9,
    trigger: { kind: "current" }, frames: [{}], offsets: [0], map: "a", seed: 1 });
  await writeJsonFile(join(screens, id.replace("44", "55"), "manifest.json"), {});
  await writeJsonFile(join(screens, "other", "manifest.json"), {});
  expect(await list("--limit", "1")).toMatchObject({ data: { total: 2, count: 1, hasMore: true } });
  expect(await list()).toMatchObject({ data: { items: expect.arrayContaining([
    expect.objectContaining({ captureId: id, complete: true, triggerTick: 9, frameCount: 1 }),
    expect.objectContaining({ complete: false, issue: expect.any(String) }),
  ]) } });
  expect(await list("--limit", "0")).toMatchObject({ ok: false });
});

it("中断清理时保留元数据相同但内容已变化的录制分段", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "rwmod-run-resume-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const recordingDirectory = join(root, "run-one-recording");
  const segment = "events-000001.jsonl.gz";
  const file = join(recordingDirectory, segment);
  await mkdir(recordingDirectory);
  await writeFile(file, "change");
  const date = "2000-01-01T00:00:00.000Z";
  await publishRun(root, "run-one", SimulatorScenarioRunRecordSchema.parse({
    schemaVersion: SIMULATOR_RUN_RECORD_VERSION, startedAt: date, finishedAt: date, recordingDirectory,
    project: { id: "sample", hash: "a".repeat(64) }, toolkit: { source: "cli", buildHash: null },
    dependencies: [], plan: null, scenario: { path: "tests/simulator/sample.rwsim.json", name: "test",
      content: { name: "test", schemaVersion: "1.0", steps: [{ type: "wait", ticks: 1 }] }, hash: "b".repeat(64) },
    map: "test.tmx", seed: 1, engine: null, startupLogPath: null, result: null, evidence: null, error: null,
    status: "success", pinned: false,
  }));
  const indexPath = join(root, "run-one.index.json");
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  const info = await stat(file);
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join("/");
  const resume = (value: string) => writeJsonFile(indexPath, { ...index, deleting: true, recordingStamps: { [segment]: value } });
  for (const previous of [stamp, stamp + "/" + sha256("source")]) {
    await resume(previous);
    expect((await cleanupSimulatorRuns(root, { dryRun: true })).planned).toEqual([]);
    expect((await cleanupSimulatorRuns(root)).removed).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("change");
  }
  await resume(stamp + "/" + sha256("change"));
  expect((await cleanupSimulatorRuns(root)).removed).toEqual(["run-one.json"]);
});

describe("rwmod CLI", () => {
  let root = "";
  let configPath = "";
  let databasePath = "";
  let officialKnowledgeRoot = "";
  let factId = "";
  const previousKnowledgeRoot = process.env["RWMOD_KNOWLEDGE_ROOT"];
  const previousKnowledgeDatabase = process.env["RWMOD_KNOWLEDGE_DATABASE"];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "rwmod-cli-"));
    const modRoot = join(root, "mod");
    await mkdir(modRoot, { recursive: true });
    const defaults = createDefaultProjectConfig("cli-fixture");
    const config = {
      ...defaults,
      modRoot: "mod",
      permissions: { write: true },
    };
    configPath = join(root, "rwmod.config.json");
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(modRoot, "mod-info.txt"), "[mod]\ntitle: CLI 测试模组\n", "utf8");
    await writeFile(
      join(modRoot, "unit.ini"),
      "[core]\nname:before\nmaxHp:100\nradius:20\nglobalScale:2\n[graphics]\nimage:unit.png\ntotal_frames:2\nframe_width:20\nframe_height:10\nscaleImagesTo:20\nimageScale:1.25\n[action_upgrade]\ntext:升级标题\ndescription:升级说明\nprice:credits=3\nisVisible:if self.hp(greaterThan=0)\n[canBuild_1]\nname:before\n",
      "utf8",
    );
    await writeFile(
      join(modRoot, "unit.png"),
      Uint8Array.of(
        137, 80, 78, 71, 13, 10, 26, 10,
        0, 0, 0, 13, 73, 72, 68, 82,
        0, 0, 0, 40, 0, 0, 0, 20,
      ),
    );
    await writeFile(join(modRoot, "代码总表.xls"), "只用于知识导入", "utf8");

    const sourcePath = join(root, "knowledge.txt");
    await writeFile(sourcePath, "[core]\nname: 单位名称\nmaxHp: 单位生命值\n", "utf8");
    const definition: SourceDefinition = {
      sourceId: "cli-knowledge",
      kind: "codeTableText",
      title: "CLI 测试知识",
      path: sourcePath,
      license: "MIT",
      redistribution: "allowed",
      gameVersions: [{ version: "1.15", channel: "stable" }],
      trust: "semantic",
    };
    const snapshot = await ingestSources([definition]);
    factId = snapshot.facts[0]?.specId ?? "";
    databasePath = join(root, "knowledge.db");
    await buildKnowledgeDatabase(snapshot, databasePath);
    officialKnowledgeRoot = join(root, "official-knowledge");
    await writeOfficialCodeTable(officialKnowledgeRoot);
    process.env["RWMOD_KNOWLEDGE_ROOT"] = officialKnowledgeRoot;
    delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
  });

  afterAll(async () => {
    if (previousKnowledgeRoot === undefined) delete process.env["RWMOD_KNOWLEDGE_ROOT"];
    else process.env["RWMOD_KNOWLEDGE_ROOT"] = previousKnowledgeRoot;
    if (previousKnowledgeDatabase === undefined) delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
    else process.env["RWMOD_KNOWLEDGE_DATABASE"] = previousKnowledgeDatabase;
    if (root.length > 0) await rm(root, { recursive: true, force: true });
  });

  it("为帮助、搜索和读取提供稳定 JSON 信封", async () => {
    const help = parsedOutput(await capture(["--json", "help"]));
    expect(help).toMatchObject({ schemaVersion: "1.0.0", command: "help", ok: true });
    expect(JSON.stringify(help)).toContain("mcp stdio");

    for (const arguments_ of [["-h", "--json"], ["--help", "--json"]]) {
      const universalHelp = parsedOutput(await capture(arguments_));
      expect(universalHelp).toMatchObject({ command: "help", ok: true });
      expect(JSON.stringify(universalHelp)).toContain("project scan");
    }
    const planHelp = parsedOutput(await capture(["change", "plan", "--help", "--json"]));
    expect(planHelp).toMatchObject({ command: "help change plan", ok: true });
    expect(JSON.stringify(planHelp)).toContain("--operations");
    expect(JSON.stringify(planHelp)).toContain("知识约束");
    const graphHelp = parsedOutput(await capture(["project", "graph-query", "--help", "--json"]));
    expect(JSON.stringify(graphHelp)).toContain("补丁版 RWMod 语法");
    const cleanupHelp = parsedOutput(await capture(["project", "clean-artifacts", "--help", "--json"]));
    expect(JSON.stringify(cleanupHelp)).toContain(".rwmod/history");

    const simulatorHelp = parsedOutput(await capture(["sim", "--help", "--json"]));
    expect(JSON.stringify(simulatorHelp)).toContain("spawn");
    expect(JSON.stringify(simulatorHelp)).toContain("unit");
    expect(JSON.stringify(simulatorHelp)).toContain("id-domains");
    const domains = parsedOutput(await capture(["sim", "id-domains", "--json"]));
    expect(domains["data"]).toEqual(expect.objectContaining({
      excludedFromEngineState: true,
      domains: expect.objectContaining({ unit: "unit:<原版对象ID>" }),
      lookup: expect.objectContaining({ unit: expect.objectContaining({ mcp: "sim_units.recordIds" }) }),
    }));

    const search = parsedOutput(
      await capture(["search", "单位", "--database", databasePath, "--limit", "1", "--json"]),
    );
    expect(search).toMatchObject({ schemaVersion: "1.0.0", command: "search", ok: true });
    expect(search["data"]).toEqual(expect.objectContaining({ total: 2, count: 1, hasMore: true }));

    const get = parsedOutput(
      await capture(["get", factId, "--database", databasePath, "--json"]),
    );
    expect(get["data"]).toEqual(expect.objectContaining({ found: true }));
  });

  it("省略数据库参数时自动使用官方综合知识库", async () => {
    const previousRoot = process.env["RWMOD_KNOWLEDGE_ROOT"];
    const previousDatabase = process.env["RWMOD_KNOWLEDGE_DATABASE"];
    process.env["RWMOD_KNOWLEDGE_ROOT"] = officialKnowledgeRoot;
    delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
    try {
      const search = parsedOutput(await capture(["search", "单位", "--limit", "1", "--json"]));
      expect(search).toMatchObject({ schemaVersion: "1.0.0", command: "search", ok: true });
      expect(search["data"]).toEqual(expect.objectContaining({ total: 2, count: 1 }));

      const get = parsedOutput(await capture(["get", factId, "--json"]));
      expect(get["data"]).toEqual(expect.objectContaining({ found: true }));

      const checked = parsedOutput(await capture(["kb", "check", "--json"]));
      expect(checked["data"]).toEqual(expect.objectContaining({
        valid: true,
        rwmodCodeTableDirectory: join(officialKnowledgeRoot, "rustedwarfare-rwmod"),
        databasePath: join(officialKnowledgeRoot, "rwmod.db"),
      }));

      const codeTablePath = join(officialKnowledgeRoot, "rustedwarfare-rwmod", "tables", "code.json");
      const codeTableBeforeBuild = await readFile(codeTablePath);
      const built = parsedOutput(await capture(["kb", "build", "--json"]));
      expect(built).toMatchObject({ schemaVersion: "1.0.0", command: "kb build", ok: true });
      expect(built["data"]).toEqual(expect.objectContaining({
        counts: expect.objectContaining({ facts: 8 }),
      }));
      expect(await readFile(codeTablePath)).toEqual(codeTableBeforeBuild);
    } finally {
      if (previousRoot === undefined) delete process.env["RWMOD_KNOWLEDGE_ROOT"];
      else process.env["RWMOD_KNOWLEDGE_ROOT"] = previousRoot;
      if (previousDatabase === undefined) delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
      else process.env["RWMOD_KNOWLEDGE_DATABASE"] = previousDatabase;
    }
  });

  it("查重保留整组路径和视觉信息，诊断汇总可按码过滤", async () => {
    const project = join(root, "audit");
    await mkdir(project);
    await writeFile(join(project, "rwmod.config.json"), JSON.stringify(createDefaultProjectConfig("audit")));
    const png = await readFile(join(root, "mod", "unit.png"));
    await writeFile(join(project, "图.png"), png);
    await writeFile(join(project, "copy.png"), png);
    const assets = parsedOutput(await capture(["project", "assets", "--project", project, "--duplicates", "--visual", "--query", "图", "--json"]));
    expect(assets).toMatchObject({ ok: true, data: { total: 1, items: [
      { duplicateBytes: png.length, visual: { width: 40 }, files: [{ path: "copy.png" }, { path: "图.png" }] },
    ] } });
    const diagnostics = parsedOutput(await capture(["project", "diagnose", "--project", project, "--summary", "--code", "RWMOD_ASSET_ORPHAN", "--json"]));
    expect(diagnostics).toMatchObject({ ok: true, data: { total: 1, items: [{ code: "RWMOD_ASSET_ORPHAN", sourceCount: 2, count: 2 }] } });
    const requests = join(root, "requests.json");
    await writeFile(requests, JSON.stringify([
      { op: "diagnostics", code: "RWMOD_ASSET_ORPHAN", summary: true },
      { op: "assets", query: "图", includeVisual: true, duplicates: true },
    ]));
    const batch = parsedOutput(await capture(["project", "batch", "--project", project, "--requests", requests, "--json"]));
    expect(batch).toMatchObject({ ok: true, data: { results: [
      { op: "diagnostics", ...diagnostics["data"] as object }, { op: "assets", ...assets["data"] as object },
    ] } });
  });

  it("扫描项目但不把 XLS 当作源码或素材", async () => {
    const summary = parsedOutput(
      await capture(["project", "summary", "--project", configPath, "--json"]),
    );
    expect(summary["data"]).toEqual(expect.objectContaining({
      projectId: "cli-fixture",
      configFileCount: 1,
      assetCount: 1,
      symbolCount: expect.any(Number),
      referenceCount: expect.any(Number),
      diagnosticCount: expect.any(Number),
      codeGraph: expect.objectContaining({ available: false, reason: "not_found" }),
    }));
    expect(summary["data"]).not.toHaveProperty("configFiles");
    expect(summary["data"]).not.toHaveProperty("assets");
    expect(summary["data"]).not.toHaveProperty("symbols");
    expect(summary["data"]).not.toHaveProperty("references");
    expect(summary["data"]).not.toHaveProperty("diagnostics");

    const scan = parsedOutput(
      await capture(["project", "scan", "--project", configPath, "--json"]),
    );
    expect(scan["data"]).toEqual(
      expect.objectContaining({
        summary: expect.objectContaining({ configFileCount: 1, assetCount: 1 }),
      }),
    );
    expect(JSON.stringify(scan["data"])).not.toContain(".xls");

    const actions = parsedOutput(
      await capture(["project", "unit-actions", "unit.ini", "--project", configPath, "--json"]),
    );
    expect(actions["data"]).toMatchObject({
      static: true,
      evaluation: "static",
      unit: { name: "before", path: "unit.ini" },
    });
    expect(JSON.stringify(actions["data"])).toContain("升级标题");
    expect(JSON.stringify(actions["data"])).toContain("before");
    const graphStatus = parsedOutput(
      await capture(["project", "graph-status", "--project", configPath, "--json"]),
    );
    expect(graphStatus["data"]).toEqual(expect.objectContaining({
      available: false,
      preferredForRead: false,
      reason: "not_found",
    }));

    const assets = parsedOutput(
      await capture(["project", "assets", "--project", configPath, "--visual", "--json"]),
    );
    expect(assets["data"]).toEqual(expect.objectContaining({ total: 1 }));
    expect(JSON.stringify(assets["data"])).toContain('"width":40');

    const visual = parsedOutput(
      await capture(["project", "asset-visual", "unit.png", "--project", configPath, "--json"]),
    );
    expect(visual["data"]).toEqual(expect.objectContaining({
      path: "unit.png",
      visual: expect.objectContaining({ width: 40, height: 20 }),
      references: expect.arrayContaining([
        expect.objectContaining({
          frame: expect.objectContaining({ widthPx: 20, heightPx: 10 }),
          coreGlobalScale: expect.objectContaining({ value: 2 }),
          display: expect.objectContaining({ widthPx: 50, heightPx: 25 }),
          runtimeRadiusPx: 40,
          radiusTiles: 2,
        }),
      ]),
    }));
  });

  it("通过 workspace 配置解析跨项目外部引用", async () => {
    const sourcePath = join(root, "mod", "external-source.ini");
    const dependencyRoot = join(root, "dependency");
    const workspacePath = join(root, "workspace.json");
    try {
      await writeFile(sourcePath, "[core]\nname:ExternalSource\nconvertTo:SHARED:DependencyUnit\n", "utf8");
      await mkdir(dependencyRoot, { recursive: true });
      await writeFile(
        join(dependencyRoot, "rwmod.config.json"),
        `${JSON.stringify(createDefaultProjectConfig("dependency"), null, 2)}\n`,
        "utf8",
      );
      await writeFile(join(dependencyRoot, "unit.ini"), "[core]\nname:DependencyUnit\n", "utf8");
      await writeFile(workspacePath, `${JSON.stringify({
        schemaVersion: "1.0.0",
        projects: [
          { projectId: "cli-fixture", configPath: "rwmod.config.json" },
          { projectId: "dependency", configPath: "dependency/rwmod.config.json" },
        ],
      }, null, 2)}\n`, "utf8");
      const output = parsedOutput(await capture([
        "project", "external-refs", "--project", configPath, "--workspace", workspacePath,
        "--target", "DependencyUnit", "--json",
      ]));
      expect(output["data"]).toMatchObject({
        sourceProjectId: "cli-fixture",
        total: 1,
        items: [expect.objectContaining({ status: "resolved", targetProjectId: "dependency" })],
      });
    } finally {
      await rm(sourcePath, { force: true });
      await rm(dependencyRoot, { recursive: true, force: true });
      await rm(workspacePath, { force: true });
    }
  });

  it("预览并分类清理模组根内受管产物", async () => {
    const modRoot = join(root, "mod");
    const plan = join(modRoot, ".rwmod", "plans", "cleanup.plan.json");
    const run = join(modRoot, ".rwmod", "simulator", "runs", "keep.json");
    const testPackage = join(modRoot, ".release", "test", "cleanup.zip");
    const officialPackage = join(modRoot, ".release", "zip", "keep.zip");
    for (const path of [plan, run, testPackage, officialPackage]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "artifact", "utf8");
    }

    const preview = parsedOutput(await capture([
      "project", "clean-artifacts", "--project", configPath,
      "--kind", "plans,testPackages", "--dry-run", "--json",
    ]));
    expect(preview["data"]).toEqual(expect.objectContaining({
      dryRun: true,
      selectedKinds: ["plans", "testPackages"],
      removedDirectoryCount: 0,
    }));
    expect(existsSync(plan)).toBe(true);
    expect(existsSync(testPackage)).toBe(true);

    const cleaned = parsedOutput(await capture([
      "project", "clean-artifacts", "--project", configPath,
      "--kind", "plans", "--kind", "testPackages", "--json",
    ]));
    expect(cleaned["data"]).toEqual(expect.objectContaining({
      selectedKinds: ["plans", "testPackages"],
      removedDirectoryCount: 2,
      removedFileCount: 2,
    }));
    expect(existsSync(plan)).toBe(false);
    expect(existsSync(testPackage)).toBe(false);
    expect(await readFile(run, "utf8")).toBe("artifact");
    expect(await readFile(officialPackage, "utf8")).toBe("artifact");
  });

  it("先生成带哈希计划，再由 change apply 唯一写入源码并创建历史", async () => {
    const operationsPath = join(root, "operations.json");
    let planPath = "";
    await writeFile(
      operationsPath,
      `${JSON.stringify([
        { kind: "setProperty", path: "unit.ini", section: "core", key: "name", value: "after", occurrence: 1 },
      ])}\n`,
      "utf8",
    );
    const before = await readFile(join(root, "mod", "unit.ini"), "utf8");
    const planned = parsedOutput(
      await capture([
        "change",
        "plan",
        "--project",
        configPath,
        "--operations",
        operationsPath,
        "--intent",
        "测试属性修改",
        "--created-at",
        "2026-07-28T00:00:00.000Z",
        "--json",
      ]),
    );
    expect(planned["ok"]).toBe(true);
    planPath = String((planned["data"] as Readonly<Record<string, unknown>>)["outputPath"]);
    expect(planPath.replaceAll("\\", "/")).toContain("/mod/.rwmod/plans/");
    expect(await readFile(join(root, "mod", "unit.ini"), "utf8")).toBe(before);

    const applied = parsedOutput(
      await capture([
        "change", "apply", "--project", configPath,
        "--plan", `.rwmod/plans/${basename(planPath)}`, "--json",
      ]),
    );
    expect(applied["data"]).toEqual(expect.objectContaining({
      applied: true,
      rolledBack: false,
      diagnosticCount: expect.any(Number),
      errorCount: expect.any(Number),
      regressions: [],
    }));
    expect(applied["data"]).not.toHaveProperty("diagnostics");
    expect(await readFile(join(root, "mod", "unit.ini"), "utf8")).toContain("name:after");

    const history = parsedOutput(
      await capture(["history", "list", "--project", configPath, "--json"]),
    );
    expect(history["data"]).toEqual(
      expect.objectContaining({
        total: expect.any(Number),
        count: 1,
        items: [expect.objectContaining({ kind: "change", entryCount: 1, changedPaths: ["unit.ini"] })],
      }),
    );
    expect(JSON.stringify(history["data"])).not.toContain("backupPath");

    const transactionId = String(
      ((history["data"] as Readonly<Record<string, unknown>>)["items"] as readonly Readonly<Record<string, unknown>>[])[0]?.["transactionId"],
    );
    const detailedHistory = parsedOutput(
      await capture(["history", "list", "--project", configPath, "--details", "--json"]),
    );
    expect(JSON.stringify(detailedHistory["data"])).toContain("backupPath");

    const restored = parsedOutput(await capture([
      "history", "restore", transactionId, "--project", configPath, "--json",
    ]));
    expect(restored["data"]).toEqual(expect.objectContaining({
      restoredTransactionId: transactionId,
      diagnosticCount: expect.any(Number),
      errorCount: expect.any(Number),
    }));
    expect(restored["data"]).not.toHaveProperty("diagnostics");
    expect(await readFile(join(root, "mod", "unit.ini"), "utf8")).toContain("name:before");
  });

  it("在计划和应用阶段都拒绝知识库禁止写入的属性", async () => {
    const operations = [
      {
        kind: "setProperty" as const,
        path: "unit.ini",
        section: "action_test",
        key: "transportTargetNow",
        value: "nearestUnit",
        occurrence: 1,
      },
    ];
    const operationsPath = join(root, "forbidden-operations.json");
    const planPath = join(root, "forbidden-plan.json");
    await writeFile(operationsPath, `${JSON.stringify(operations)}\n`, "utf8");
    const previousRoot = process.env["RWMOD_KNOWLEDGE_ROOT"];
    const previousDatabase = process.env["RWMOD_KNOWLEDGE_DATABASE"];
    process.env["RWMOD_KNOWLEDGE_ROOT"] = officialKnowledgeRoot;
    delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
    try {
      const planned = await capture([
        "change", "plan",
        "--project", configPath,
        "--operations", operationsPath,
        "--intent", "验证知识门禁",
        "--json",
      ]);
      expect(planned.code).toBe(1);
      expect(JSON.stringify(parsedOutput(planned))).toContain("知识库拒绝写入 [action_test] transportTargetNow");

      const forged = createChangePlan(await scanProject(configPath), {
        intent: "绕过计划阶段",
        operations,
      });
      await writeFile(planPath, `${JSON.stringify(forged, null, 2)}\n`, "utf8");
      const applied = await capture([
        "change", "apply", "--project", configPath, "--plan", planPath, "--json",
      ]);
      expect(applied.code).toBe(1);
      expect(JSON.stringify(parsedOutput(applied))).toContain("知识库拒绝写入 [action_test] transportTargetNow");
    } finally {
      if (previousRoot === undefined) delete process.env["RWMOD_KNOWLEDGE_ROOT"];
      else process.env["RWMOD_KNOWLEDGE_ROOT"] = previousRoot;
      if (previousDatabase === undefined) delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
      else process.env["RWMOD_KNOWLEDGE_DATABASE"] = previousDatabase;
    }
  });

  it("生成确定性 ZIP，并对未知命令返回稳定错误码", async () => {
    const canonicalModRoot = await realpath(join(root, "mod"));
    const firstPath = join(canonicalModRoot, ".release", "test", "first.zip");
    const secondPath = join(canonicalModRoot, ".release", "test", "second.zip");
    const first = parsedOutput(
      await capture(["pack", "--project", configPath, "--output", "first.zip", "--json"]),
    );
    const second = parsedOutput(
      await capture(["pack", "--project", configPath, "--output", "second.zip", "--json"]),
    );
    const firstData = first["data"] as Readonly<Record<string, unknown>>;
    const secondData = second["data"] as Readonly<Record<string, unknown>>;
    expect(firstData["contentHash"]).toBe(secondData["contentHash"]);
    expect(firstData).toMatchObject({
      outputPath: firstPath,
      zipOutputPath: join(canonicalModRoot, ".release", "zip", "CLI 测试模组.zip"),
      rwmodOutputPath: join(canonicalModRoot, ".release", "rwmod", "CLI 测试模组.rwmod"),
    });
    expect(secondData["outputPath"]).toBe(secondPath);
    expect(JSON.stringify(firstData["entries"])).not.toContain(".xls");

    const outside = await capture([
      "pack", "--project", configPath, "--output", join(root, "outside.zip"), "--json",
    ]);
    expect(outside.code).toBe(1);
    expect(JSON.stringify(parsedOutput(outside))).toContain("越过模组根目录");

    const invalid = await capture(["unknown-command", "--json"]);
    expect(invalid.code).toBe(2);
    expect(parsedOutput(invalid)).toMatchObject({
      schemaVersion: "1.0.0",
      command: "unknown-command",
      ok: false,
      error: { code: "RWMOD_CLI_USAGE" },
    });
  });

  it("知识构建只读取显式来源清单，不发现相邻真实表格", async () => {
    const sourcePath = join(root, "manifest-source.txt");
    const manifestPath = join(root, "sources.json");
    const canonicalPath = join(root, "canonical-from-manifest");
    const outputDatabase = join(root, "manifest.db");
    await writeFile(sourcePath, "[core]\nname: 最小合成语料\n", "utf8");
    await writeFile(join(root, "未列入清单.xls"), "不得读取", "utf8");
    await writeFile(
      manifestPath,
      `${JSON.stringify({
        sources: [{
          sourceId: "manifest-only",
          kind: "codeTableText",
          title: "显式最小来源",
          path: "./manifest-source.txt",
          license: "MIT",
          redistribution: "allowed",
          gameVersions: [{ version: "1.15", channel: "stable" }],
          trust: "semantic",
        }],
        reviews: [],
      })}\n`,
      "utf8",
    );

    const previousRoot = process.env["RWMOD_KNOWLEDGE_ROOT"];
    process.env["RWMOD_KNOWLEDGE_ROOT"] = join(root, "不存在的官方知识库");
    try {
      const built = parsedOutput(await capture([
        "kb", "build",
        "--sources", manifestPath,
        "--canonical", canonicalPath,
        "--database", outputDatabase,
        "--no-routes",
        "--json",
      ]));
      expect(built).toMatchObject({ ok: true });
      expect(built["data"]).toEqual(expect.objectContaining({
        counts: expect.objectContaining({ sources: 1, facts: 1 }),
      }));
      expect(JSON.stringify(built["data"])).not.toContain("未列入清单.xls");
      expect(existsSync(join(canonicalPath, "routes"))).toBe(false);

      const checked = parsedOutput(await capture([
        "kb", "check",
        "--canonical", canonicalPath,
        "--json",
      ]));
      expect(checked["data"]).toEqual(expect.objectContaining({
        valid: true,
        canonicalDirectory: canonicalPath,
      }));
      expect((checked["data"] as Readonly<Record<string, unknown>>)["databasePath"]).toBeUndefined();

      const partial = await capture(["kb", "build", "--sources", manifestPath, "--json"]);
      expect(partial.code).toBe(2);
      expect(parsedOutput(partial)).toMatchObject({
        ok: false,
        error: { code: "RWMOD_CLI_USAGE" },
      });
    } finally {
      if (previousRoot === undefined) delete process.env["RWMOD_KNOWLEDGE_ROOT"];
      else process.env["RWMOD_KNOWLEDGE_ROOT"] = previousRoot;
    }
  });

  it("检查、确定性构建并隔离安装八个 Skill", async () => {
    const skillsRoot = resolve(import.meta.dirname, "../../../skills");
    const firstOutput = join(root, "skills-first");
    const secondOutput = join(root, "skills-second");
    const checked = parsedOutput(await capture([
      "skill", "check", "--source", skillsRoot, "--json",
    ]));
    const checkData = checked["data"] as Readonly<Record<string, unknown>>;
    const skillChecks = checkData["skills"] as readonly Readonly<Record<string, unknown>>[];
    expect(skillChecks).toHaveLength(8);
    expect(skillChecks.filter((item) => item["name"] !== "rwmod")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
        expect.objectContaining({ evaluationCount: 12 }),
      ]),
    );

    const first = parsedOutput(await capture([
      "skill", "build", "--source", skillsRoot, "--output", firstOutput, "--json",
    ]));
    const second = parsedOutput(await capture([
      "skill", "build", "--source", skillsRoot, "--output", secondOutput, "--json",
    ]));
    const deterministicFields = (value: unknown): unknown =>
      (value as readonly Readonly<Record<string, unknown>>[]).map((artifact) => ({
        name: artifact["name"],
        size: artifact["size"],
        contentHash: artifact["contentHash"],
      }));
    const firstArtifacts = (first["data"] as Readonly<Record<string, unknown>>)["artifacts"];
    const secondArtifacts = (second["data"] as Readonly<Record<string, unknown>>)["artifacts"];
    expect(deterministicFields(firstArtifacts)).toEqual(deterministicFields(secondArtifacts));

    const codexDirectory = join(root, "codex-skills");
    const claudeDirectory = join(root, "claude-skills");
    const installed = parsedOutput(await capture([
      "skill", "install",
      "--source", skillsRoot,
      "--target", "both",
      "--codex-dir", codexDirectory,
      "--claude-dir", claudeDirectory,
      "--json",
    ]));
    expect((installed["data"] as Readonly<Record<string, unknown>>)["installed"]).toHaveLength(16);
    expect(await readFile(join(codexDirectory, "rwmod", "SKILL.md"), "utf8")).toContain("name: rwmod");
    expect(await readFile(join(codexDirectory, "rwmod-codegraph", "SKILL.md"), "utf8")).toContain("upstream/dist/bin/codegraph.js");
    expect(await readFile(join(claudeDirectory, "rwmod-query", "SKILL.md"), "utf8")).toContain("name: rwmod-query");
    expect(await readFile(join(codexDirectory, "rwmod-simulator", "SKILL.md"), "utf8")).toContain("sim spawn");
    expect((await readFile(join(codexDirectory, ".rwmod-toolkit-stamp"), "utf8")).trim())
      .toBe(await skillFingerprint(skillsRoot));
  });
});
