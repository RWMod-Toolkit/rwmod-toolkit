import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { sha256 } from "@rwmod/schema";
import {
  applyChangePlan,
  createChangePlan,
  createDefaultProjectConfig,
  describeAssetVisual,
  listHistory,
  parseAssetVisualMetadata,
  packProject,
  prepareChangePlan,
  queryProject,
  restoreHistoryEntries,
  restoreHistoryTransaction,
  resolveEffective,
  resolveInsideRoot,
  scanProject,
  validateChangeOperationsAgainstKnowledge,
} from "./index.js";

const temporaryRoots: string[] = [];

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  bytes.set([0, 0, 0, 13, 73, 72, 68, 82], 8);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function animatedWebpHeader(frameCount: number): Uint8Array {
  const bytes = new Uint8Array(30 + (frameCount * 8));
  bytes.set([..."RIFF"].map((value) => value.charCodeAt(0)), 0);
  bytes.set([..."WEBP"].map((value) => value.charCodeAt(0)), 8);
  bytes.set([..."VP8X"].map((value) => value.charCodeAt(0)), 12);
  bytes[16] = 10;
  bytes[20] = 0x02;
  bytes[24] = 1;
  bytes[27] = 2;
  for (let index = 0; index < frameCount; index += 1) {
    bytes.set([..."ANMF"].map((value) => value.charCodeAt(0)), 30 + (index * 8));
  }
  return bytes;
}

describe("贴图视觉尺寸与地块换算", () => {
  it("按 ANMF 块数报告 WebP 动画帧数", () => {
    expect(parseAssetVisualMetadata(animatedWebpHeader(2))).toEqual({
      format: "webp",
      width: 2,
      height: 3,
      frameCount: 2,
      animated: true,
    });
  });

  it("只读图像头并按 scaleImagesTo、imageScale、radius 计算估算", async () => {
    const png = parseAssetVisualMetadata(pngHeader(80, 40));
    expect(png).toEqual({ format: "png", width: 80, height: 40, frameCount: 1, animated: false });
    const jpeg = parseAssetVisualMetadata(
      Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x0a, 0x00, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    );
    expect(jpeg).toEqual({ format: "jpeg", width: 20, height: 10, frameCount: 1, animated: false });

    const root = await temporaryDirectory("rwmod-asset-visual-");
    const config = createDefaultProjectConfig("asset-visual-test");
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:VisualUnit",
        "radius:40",
        "[graphics]",
        "image:sheet.png",
        "total_frames:4",
        "frame_width:20",
        "frame_height:10",
        "scaleImagesTo:40",
        "imageScale:1.5",
        "animateFrameStart:0",
        "animateFrameEnd:3",
        "animateFrameSpeed:2",
        "image_turret:turret.png",
        "scaleTurretImagesTo:30",
        "turretImageScale:2",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(root, "sheet.png"), pngHeader(80, 40));
    await writeFile(join(root, "turret.png"), pngHeader(60, 20));

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.assets[0]?.visual).toEqual(png);
    const description = describeAssetVisual(index, "sheet.png");
    expect(description.visual).toEqual(png);
    expect(description.referenceCount).toBe(1);
    expect(description.references[0]).toMatchObject({
      tileSizePx: 20,
      totalFrames: { value: 4 },
      frame: { count: 4, widthPx: 20, heightPx: 10, widthTiles: 1, heightTiles: 0.5 },
      display: { scaleFactor: 3, widthPx: 60, heightPx: 30, widthTiles: 3, heightTiles: 1.5 },
      radius: { value: 40 },
      radiusTiles: 2,
      animation: {
        frameStart: { value: 0 },
        frameEnd: { value: 3 },
        frameSpeed: { value: 2 },
      },
    });
    const turretDescription = describeAssetVisual(index, "turret.png");
    expect(turretDescription.references[0]).toMatchObject({
      propertyKey: "image_turret",
      display: { scaleFactor: 1, widthPx: 60, heightPx: 20 },
      scaleTurretImagesTo: { value: 30 },
      turretImageScale: { value: 2 },
    });

    await writeFile(
      join(root, "unit.ini"),
      (await readFile(join(root, "unit.ini"), "utf8")).replace("imageScale:1.5", "imageScale:${memory.scale}"),
      "utf8",
    );
    const unknownScale = describeAssetVisual(
      await scanProject(root, { includeOrphanAssetDiagnostics: false }),
      "sheet.png",
    );
    expect(unknownScale.references[0]?.display).toMatchObject({ scaleFactor: null, widthPx: null, heightPx: null });
  });

  it("按引用类型隔离主体、炮塔、Effect、Decal 与 Projectile 的缩放", async () => {
    const root = await temporaryDirectory("rwmod-asset-usage-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("asset-usage-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:UsageUnit",
        "radius:20",
        "[graphics]",
        "image:body.png",
        "scaleImagesTo:10",
        "imageScale:3",
        "image_turret:turret.png",
        "[effect_pulse]",
        "image:effect.png",
        "total_frames:2",
        "scaleFrom:0.5",
        "scaleTo:2",
        "[decal_mark]",
        "image:decal.png",
        "imageScale:2",
        "imageScaleX:3",
        "imageScaleY:0.5",
        "[projectile_shot]",
        "image:projectile.png",
        "drawSize:1.5",
        "directDamage:1",
        "life:10",
      ].join("\n"),
      "utf8",
    );
    await Promise.all([
      writeFile(join(root, "body.png"), pngHeader(40, 20)),
      writeFile(join(root, "turret.png"), pngHeader(60, 20)),
      writeFile(join(root, "effect.png"), pngHeader(80, 40)),
      writeFile(join(root, "decal.png"), pngHeader(30, 20)),
      writeFile(join(root, "projectile.png"), pngHeader(10, 4)),
    ]);

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(describeAssetVisual(index, "turret.png").references[0]).toMatchObject({
      usage: "turret",
      display: { scaleFactor: 1, widthPx: 60, heightPx: 20 },
    });
    expect(describeAssetVisual(index, "effect.png").references[0]).toMatchObject({
      usage: "effect",
      frame: { count: 2, widthPx: 40, heightPx: 40 },
      display: { scaleFactor: 0.5, widthPx: 20, heightPx: 20 },
      displayEnd: { scaleFactor: 2, widthPx: 80, heightPx: 80 },
    });
    expect(describeAssetVisual(index, "decal.png").references[0]).toMatchObject({
      usage: "decal",
      display: { scaleFactor: null, scaleFactorX: 6, scaleFactorY: 1, widthPx: 180, heightPx: 20 },
    });
    expect(describeAssetVisual(index, "projectile.png").references[0]).toMatchObject({
      usage: "projectile",
      display: { scaleFactor: 1.5, widthPx: 15, heightPx: 6 },
    });
  });

  it("按原版整数分帧并应用有效 core.globalScale 与运行时 radius", async () => {
    const root = await temporaryDirectory("rwmod-asset-global-scale-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("asset-global-scale-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:ScaledUnit",
        "radius:21",
        "globalScale:1.5",
        "[graphics]",
        "image:sheet.png",
        "total_frames:2",
        "scaleImagesTo:10",
        "imageScale:2",
        "image_turret:turret.png",
        "scaleTurretImagesTo:30",
      ].join("\n"),
      "utf8",
    );
    await Promise.all([
      writeFile(join(root, "sheet.png"), pngHeader(41, 20)),
      writeFile(join(root, "turret.png"), pngHeader(60, 20)),
    ]);

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(describeAssetVisual(index, "sheet.png").references[0]).toMatchObject({
      coreGlobalScale: { value: 1.5 },
      effectiveGlobalScale: 1.5,
      frame: { count: 2, widthPx: 20, heightPx: 20 },
      display: { scaleFactor: 1.5, widthPx: 30, heightPx: 30 },
      radius: { value: 21 },
      runtimeRadiusPx: 31,
      radiusTiles: 1.55,
    });
    expect(describeAssetVisual(index, "turret.png").references[0]).toMatchObject({
      display: { scaleFactor: 0.75, widthPx: 45, heightPx: 15 },
      runtimeRadiusPx: 31,
    });
  });

  it("描述 copyFrom 与 @copyFromSection 展开的有效素材消费者", async () => {
    const root = await temporaryDirectory("rwmod-asset-inheritance-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("asset-inheritance-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "base.ini"),
      [
        "[core]",
        "name:BaseUnit",
        "radius:10",
        "[graphics]",
        "image:shared.png",
        "scaleImagesTo:20",
        "[effect_parent]",
        "image:effect.png",
        "scaleFrom:0.5",
        "scaleTo:1",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(root, "child.ini"),
      [
        "[core]",
        "copyFrom:base.ini",
        "name:ChildUnit",
        "radius:30",
        "globalScale:2",
        "[graphics]",
        "imageScale:2",
        "[effect_child]",
        "@copyFromSection:effect_parent",
        "scaleFrom:2",
        "scaleTo:3",
      ].join("\n"),
      "utf8",
    );
    await Promise.all([
      writeFile(join(root, "shared.png"), pngHeader(40, 20)),
      writeFile(join(root, "effect.png"), pngHeader(40, 20)),
    ]);

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    const shared = describeAssetVisual(index, "shared.png");
    expect(shared.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "base.ini", section: "graphics", display: expect.objectContaining({ widthPx: 20 }) }),
      expect.objectContaining({
        path: "child.ini",
        section: "graphics",
        display: expect.objectContaining({ widthPx: 80 }),
        runtimeRadiusPx: 60,
      }),
    ]));

    const inheritedEffect = describeAssetVisual(index, "effect.png").references.find(
      (reference) => reference.path === "child.ini" && reference.section === "effect_child",
    );
    expect(inheritedEffect).toMatchObject({
      usage: "effect",
      display: { widthPx: 80, heightPx: 40 },
      displayEnd: { widthPx: 120, heightPx: 60 },
    });
  });
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined && root.startsWith(tmpdir())) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

describe("确定性打包", () => {
  it("按 mod-info 标题在模组根目录生成 ZIP 与 RWMOD 正式产物", async () => {
    const root = await temporaryDirectory("rwmod-release-");
    const modRoot = join(root, "mod");
    await mkdir(modRoot, { recursive: true });
    const config = {
      ...createDefaultProjectConfig("release-test"),
      modRoot: "mod",
    };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(modRoot, "mod-info.txt"), "[mod]\ntitle: 正式模组\n", "utf8");
    await writeFile(join(modRoot, "单位.ini"), "[core]\nname:单位\n", "utf8");

    const result = await packProject(root);
    const canonicalModRoot = await realpath(modRoot);
    const outputPath = join(canonicalModRoot, ".release", "test", "release-test.zip");
    const zipOutputPath = join(canonicalModRoot, ".release", "zip", "正式模组.zip");
    const rwmodOutputPath = join(canonicalModRoot, ".release", "rwmod", "正式模组.rwmod");
    expect(result).toMatchObject({ outputPath, zipOutputPath, rwmodOutputPath });
    const initialArchive = await readFile(outputPath);
    expect(initialArchive).toEqual(await readFile(zipOutputPath));
    expect(await readFile(zipOutputPath)).toEqual(await readFile(rwmodOutputPath));
    expect(Object.keys(unzipSync(await readFile(zipOutputPath))).sort()).toEqual(["mod-info.txt", "单位.ini"]);

    await writeFile(join(modRoot, "单位.ini"), "[core]\nname:更新单位\n", "utf8");
    const repacked = await packProject(root);
    const repackedArchive = await readFile(outputPath);
    expect(repacked.outputPath).toBe(outputPath);
    expect(repackedArchive).not.toEqual(initialArchive);
    expect(repackedArchive).toEqual(await readFile(repacked.zipOutputPath));
  });

  it("固定 ZIP 字节并排除工具元数据、点目录、Markdown、备份与私有数据", async () => {
    const root = await temporaryDirectory("rwmod-pack-");
    const modRoot = join(root, "mod");
    await mkdir(join(modRoot, ".rwmod"), { recursive: true });
    await mkdir(join(modRoot, ".codegraph"), { recursive: true });
    await mkdir(join(modRoot, ".git"), { recursive: true });
    await mkdir(join(modRoot, ".local"), { recursive: true });
    await mkdir(join(modRoot, ".tool-cache"), { recursive: true });
    await mkdir(join(modRoot, "units", ".generated"), { recursive: true });
    await mkdir(join(modRoot, "nested"), { recursive: true });
    await mkdir(join(modRoot, "knowledge", "local"), { recursive: true });
    await mkdir(join(modRoot, "tests", "simulator"), { recursive: true });
    const defaults = createDefaultProjectConfig("pack-test");
    expect(defaults.packing.exclude).toContain(".codegraph/**");
    expect(defaults.packing.exclude).toContain(".release/**");
    const config = {
      ...defaults,
      modRoot: "mod",
      packing: {
        include: ["**/*", ".tool-cache/**", "units/.generated/**"],
        exclude: ["**/skip.png"],
        fixedTimestamp: "1980-01-01T00:00:00.000Z",
        outputName: "first.zip",
      },
    };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(modRoot, "mod-info.txt"), "[mod]\ntitle: 确定性测试\n", "utf8");
    await writeFile(join(modRoot, "单位.ini"), "[core]\nname:单位\n", "utf8");
    await writeFile(join(modRoot, "image.png"), Buffer.from([1, 2, 3]));
    await writeFile(join(modRoot, "skip.png"), Buffer.from([4]));
    await writeFile(join(modRoot, "old.ini.bak"), "bak", "utf8");
    await writeFile(join(modRoot, "代码表.xls"), "knowledge only", "utf8");
    await writeFile(join(modRoot, ".rwmod", "state.json"), "{}", "utf8");
    await writeFile(join(modRoot, ".codegraph", "index.db"), "index", "utf8");
    await writeFile(join(modRoot, ".git", "config"), "private", "utf8");
    await writeFile(join(modRoot, ".local", "private.txt"), "private", "utf8");
    await writeFile(join(modRoot, ".tool-cache", "cache.bin"), "tool", "utf8");
    await writeFile(join(modRoot, "units", ".generated", "cache.ini"), "tool", "utf8");
    await writeFile(join(modRoot, "rwmod.config.json"), "{}", "utf8");
    await writeFile(join(modRoot, "codegraph.json"), "{}", "utf8");
    await writeFile(join(modRoot, "build.json"), "{}", "utf8");
    await writeFile(join(modRoot, "README.MD"), "# 说明", "utf8");
    await writeFile(join(modRoot, "nested", "rwmod.config.json"), "{}", "utf8");
    await writeFile(join(modRoot, "nested", "codegraph.json"), "{}", "utf8");
    await writeFile(join(modRoot, "nested", "build.json"), "{}", "utf8");
    await writeFile(join(modRoot, "nested", "notes.markdown"), "# 说明", "utf8");
    await writeFile(join(modRoot, "knowledge", "local", "private.txt"), "private", "utf8");
    await writeFile(join(modRoot, "tests", "simulator", "smoke.rwsim.json"), "{}", "utf8");

    const first = await packProject(root);
    const second = await packProject(root, "second.zip");
    const canonicalModRoot = await realpath(modRoot);
    expect(first.outputPath).toBe(join(canonicalModRoot, ".release", "test", "first.zip"));
    expect(second.outputPath).toBe(join(canonicalModRoot, ".release", "test", "second.zip"));
    expect(first.contentHash).toBe(second.contentHash);
    expect(await readFile(first.outputPath)).toEqual(await readFile(second.outputPath));
    expect(first.entries).toEqual(["image.png", "mod-info.txt", "单位.ini"]);
    expect(Object.keys(unzipSync(await readFile(first.outputPath))).sort()).toEqual(["image.png", "mod-info.txt", "单位.ini"]);
    await expect(packProject(root, join(root, "outside.zip"))).rejects.toThrow("越过模组根目录");
  });
});

async function createSyntheticProject(): Promise<{ readonly root: string; readonly marker: string }> {
  const root = await temporaryDirectory("rwmod-core-");
  const marker = join(root, "probe-ran.txt");
  const config = {
    ...createDefaultProjectConfig("core-test"),
    probe: {
      command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      allowedEnvironment: [],
    },
  };
  await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await writeFile(
    join(root, "base.template"),
    "[core]\r\nname:Parent\r\nmaxHp:100\r\nimage:Tank.PNG\r\n",
    "utf8",
  );
  await writeFile(
    join(root, "unit.ini"),
    [
      "[core]",
      "name:Child",
      "copyFrom:/base.template",
      "strictLevel:1",
      "maxHp:bad",
      "maxHp:200",
      "canAttackLandUnits:maybe",
      "transportUnitsRequireTag:运输单位",
      "@memory 中文内存:number",
      "@memory 来源内存:number",
      "setUnitMemory:中文内存=customTarget1.readUnitMemory('来源内存',type='float')",
      "showMessageToPlayer:这不是布尔值",
      "isLockedMessage:这也不是布尔值",
      "drawSize:2",
      "canBuild_1_name:Parent",
      "logic:if (self.hp > 0",
      "memoryCheck:if memory.中文内存 > 0",
      "image:/tank.png",
      "[effect_flash]",
      "priority:high",
      "[projectile_main]",
      "directDamage:20",
      "explodeEffect:CUSTOM:flash, CUSTOM:missingEffect",
      "[turret_main]",
      "projectile:missing",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(root, "cycle-a.template"), "[core]\ncopyFrom:cycle-b.template\n", "utf8");
  await writeFile(join(root, "cycle-b.template"), "[core]\ncopyFrom:cycle-a.template\n", "utf8");
  await writeFile(join(root, "ignored.ini.bak"), "这不是有效配置", "utf8");
  await writeFile(join(root, "Tank.PNG"), Buffer.from([1, 2, 3]));
  await writeFile(join(root, "unused.png"), Buffer.from([4, 5, 6]));
  return { root, marker };
}

async function enableWrite(root: string): Promise<void> {
  const path = join(root, "rwmod.config.json");
  const config = JSON.parse(await readFile(path, "utf8")) as { permissions: { write: boolean } };
  config.permissions.write = true;
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

describe("项目扫描与诊断", () => {
  it("引用分页保持排序，切换筛选或重扫后不读取上一页的缓存", async () => {
    const { root } = await createSyntheticProject();
    const index = await scanProject(root);
    const query = { kind: "references" as const, includeExternal: true };
    const sorted = [...index.references].sort((a, b) => a.referenceId.localeCompare(b.referenceId, "en"));
    expect(queryProject(index, { ...query, limit: 1 }).items).toEqual(sorted.slice(0, 1));
    expect(queryProject(index, { ...query, offset: 1 }).items).toEqual(sorted.slice(1, 11));
    const assets = { ...query, referenceKind: "assetUse" as const };
    const before = queryProject(index, assets).total;
    expect(before).toBe(index.references.filter(r => r.kind === "assetUse").length);
    await writeFile(join(root, "unit.ini"), "[core]\nname:Child\n");
    const next = await scanProject(root);
    expect(queryProject(next, assets).total).toBeLessThan(before);
    expect(queryProject(next, assets).total).toBe(next.references.filter(r => r.kind === "assetUse").length);
  });

  it("报告显式或默认建筑框偏移与 footprint 中心不一致", async () => {
    const root = await temporaryDirectory("rwmod-footprint-offset-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("footprint-offset-test"), null, 2)}\n`,
      "utf8",
    );
    const unitPath = join(root, "building.ini");
    const writeBuilding = async (footprint: string, explicitX = true): Promise<void> => writeFile(
      unitPath,
      [
        "[core]",
        "name:测试建筑",
        "mass:1000",
        "maxHp:1000",
        "radius:30",
        `footprint:${footprint}`,
        ...(explicitX ? ["buildingToFootprintOffsetX:0"] : []),
        "buildingToFootprintOffsetY:20",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:BUILDING",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );

    await writeBuilding("-2,0,1,3");
    const before = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(before.diagnostics.find((item) => item.code === "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH")).toMatchObject({
      category: "compatibility",
      severity: "warning",
      path: "building.ini",
      details: { axis: "Y", actual: 20, expected: 40 },
    });

    await writeBuilding("-2,-1,1,2");
    const after = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(after.diagnostics.some((item) => item.code === "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH")).toBe(false);

    await writeBuilding("-2,-1,1,2", false);
    const defaulted = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(defaulted.diagnostics.find((item) => item.code === "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH")).toMatchObject({
      category: "compatibility",
      severity: "warning",
      path: "building.ini",
      details: { axis: "X", actual: 10, defaulted: true, expected: 0 },
    });
  });

  it("旧版目标不套用 1.15 单位必填规则", async () => {
    const root = await temporaryDirectory("rwmod-legacy-diagnostics-");
    const defaults = createDefaultProjectConfig("legacy-test");
    const config = {
      ...defaults,
      target: { primary: { version: "1.14", channel: "legacy" }, compatibility: [] },
    };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "unit.ini"), "[core]\nname:LegacyUnit\n", "utf8");

    const index = await scanProject(root);
    expect(index.diagnostics.some((diagnostic) => diagnostic.code === "RWMOD_REQUIRED_UNIT_PROPERTY")).toBe(false);
  });

  it("按类型和名称解析 defineUnitMemory 声明", async () => {
    const root = await temporaryDirectory("rwmod-memory-declaration-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("memory-declaration-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:MemoryUnit",
        "mass:1",
        "maxHp:1",
        "price:0",
        "radius:1",
        "defineUnitMemory:number counter, bool rolled, ammo:number",
        "updateUnitMemory:counter = memory.counter + 1",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[hiddenAction_roll]",
        "autoTrigger:if memory.counter >= 10 and not memory.rolled",
        "setUnitMemory:rolled = true",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.symbols.filter((symbol) => symbol.kind === "memory").map((symbol) => symbol.name).sort()).toEqual([
      "ammo",
      "counter",
      "rolled",
    ]);
    expect(
      index.references
        .filter((reference) => reference.kind === "memoryRead" || reference.kind === "memoryWrite")
        .every((reference) => reference.resolvedSymbolIds.length === 1),
    ).toBe(true);
  });

  it("允许 readUnitMemory 动态读取未静态声明的名称", async () => {
    const root = await temporaryDirectory("rwmod-dynamic-memory-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("dynamic-memory-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:DynamicMemory",
        "defineUnitMemory:number result",
        "[hiddenAction_read]",
        "setUnitMemory:result=self.readUnitMemory('runtimeValue',type='number')",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.diagnostics.some((item) => item.code === "RWMOD_REFERENCE_UNKNOWN")).toBe(false);
    expect(index.references.find((reference) => reference.target === "runtimeValue"))
      .toEqual(expect.objectContaining({ kind: "memoryRead", external: true, resolvedSymbolIds: [] }));
  });

  it("扫描遵循 packing include 与 exclude", async () => {
    const root = await temporaryDirectory("rwmod-scan-rules-");
    const config = createDefaultProjectConfig("scan-rules-test");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify({
        ...config,
        customExtensions: [".md"],
        packing: { ...config.packing, exclude: [...config.packing.exclude, "*RWMod学习调查.md"] },
      }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(root, "unit.ini"), "[core]\nname:Included\n", "utf8");
    await writeFile(join(root, "sample-RWMod学习调查.md"), "[core]\nname:Excluded\n", "utf8");

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.configFiles.map(({ path }) => path)).toEqual(["unit.ini"]);
  });

  it("拒绝 updateUnitMemory 复合赋值", async () => {
    const root = await temporaryDirectory("rwmod-memory-operator-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("memory-operator-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "all-units.template"),
      [
        "[core]",
        "mass:1",
        "maxHp:1",
        "price:0",
        "radius:1",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:InvalidMemoryUpdate\ndefineUnitMemory:number counter\nupdateUnitMemory:counter += 1\n",
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.diagnostics.filter((diagnostic) => diagnostic.code === "RWMOD_MEMORY_ASSIGNMENT_OPERATOR")).toMatchObject([
      { path: "unit.ini", details: { key: "updateUnitMemory", operator: "+=" } },
    ]);
  });

  it("按最终继承结果检查被同键覆盖的 Memory 声明", async () => {
    const root = await temporaryDirectory("rwmod-effective-memory-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("effective-memory-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "first.template"),
      [
        "[core]",
        "mass:1",
        "maxHp:1",
        "price:0",
        "radius:1",
        "defineUnitMemory:boolean first",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[hiddenAction_mark]",
        "setUnitMemory:first=true",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(root, "second.template"), "[core]\ndefineUnitMemory:boolean second\n", "utf8");
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:MemoryMerge\ncopyFrom:first.template, second.template\n",
      "utf8",
    );

    const invalid = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(invalid.diagnostics.filter((item) => item.code === "RWMOD_EFFECTIVE_MEMORY_UNDECLARED")).toMatchObject([
      { path: "first.template", details: { consumerPath: "unit.ini", memoryName: "first" } },
    ]);

    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:MemoryMerge\ncopyFrom:first.template, second.template\ndefineUnitMemory:boolean first, boolean second\n",
      "utf8",
    );
    const valid = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(valid.diagnostics.some((item) => item.code === "RWMOD_EFFECTIVE_MEMORY_UNDECLARED")).toBe(false);
  });

  it("提示自定义 credits 与原版队伍资金重名", async () => {
    const root = await temporaryDirectory("rwmod-resource-collision-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("resource-collision-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:CreditCollision",
        "mass:1",
        "maxHp:1",
        "price:0",
        "radius:1",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[resource_credits]",
        "hidden:false",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.diagnostics.filter((item) => item.code === "RWMOD_RESOURCE_BUILTIN_COLLISION")).toMatchObject([
      { path: "unit.ini", severity: "warning", details: { resourceName: "credits", section: "resource_credits" } },
    ]);
  });

  it("按实际注册顺序判断行动重名，并按消费单位报告替换冲突", async () => {
    const root = await temporaryDirectory("rwmod-registration-");
    await writeFile(join(root, "rwmod.config.json"), JSON.stringify(createDefaultProjectConfig("registration-test")));
    for (const [path, source] of Object.entries({
      "base.template": "[core]\noverrideAndReplace:Tank,boat",
      "a.ini": "[core]\nname:A\ncopyFrom:base.template\n[hiddenAction_test]\ntext:hit\n[action_TEST]\naddResources:hp=10",
      "b.ini": "[core]\nname:B\noverrideAndReplace:tank\n[action_test]\naddResources:hp=0\n[hiddenAction_Test]\ntext:no",
    })) await writeFile(join(root, path), source);
    const { diagnostics } = await scanProject(root);
    expect(diagnostics.filter(d => d.code === "RWMOD_DUPLICATE_ACTION_NAME")).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "a.ini", engineFatal: true, details: expect.objectContaining({ previousSection: "action_TEST" }) }),
      expect.objectContaining({ path: "b.ini", engineFatal: false, severity: "warning" }),
    ]));
    const replacements = diagnostics.filter(d => d.code === "RWMOD_OVERRIDE_REPLACE_COLLISION");
    expect(replacements).toHaveLength(2);
    expect(replacements.find(d => d.path === "base.template")?.details).toMatchObject({
      consumerPath: "a.ini", competingUnits: ["a.ini", "b.ini"], target: "tank",
    });
  });

  it("报告原版必填的单位价格", async () => {
    const root = await temporaryDirectory("rwmod-required-price-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("required-price-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:PriceUnit",
        "mass:1",
        "maxHp:1",
        "radius:1",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.diagnostics.filter((diagnostic) => diagnostic.code === "RWMOD_REQUIRED_UNIT_PROPERTY")).toMatchObject([
      { path: "unit.ini", details: { section: "core", key: "price" } },
    ]);
  });

  it("覆盖继承、类型、引用、素材与不执行 probe", async () => {
    const project = await createSyntheticProject();
    const index = await scanProject(project.root);
    const codes = new Set(index.diagnostics.map((diagnostic) => diagnostic.code));

    expect(index.configFiles.map((file) => file.path)).not.toContain("ignored.ini.bak");
    expect([...codes]).toEqual(
      expect.arrayContaining([
        "RWMOD_DUPLICATE_KEY",
        "RWMOD_TYPE_BOOLEAN",
        "RWMOD_LOGIC_BOOLEAN_UNBALANCED",
        "RWMOD_REFERENCE_UNKNOWN",
        "RWMOD_PATH_CASE_MISMATCH",
        "RWMOD_ASSET_ORPHAN",
        "RWMOD_INHERITANCE_CYCLE",
      ]),
    );
    expect(
      index.diagnostics
        .filter((diagnostic) => diagnostic.code === "RWMOD_TYPE_BOOLEAN")
        .map((diagnostic) => diagnostic.message),
    ).toEqual(["canAttackLandUnits 需要布尔值或 LogicBoolean"]);
    expect(
      index.diagnostics
        .filter((diagnostic) => diagnostic.code === "RWMOD_TYPE_INTEGER")
        .map((diagnostic) => diagnostic.message),
    ).toEqual([]);
    expect(index.references.find((reference) => reference.target === "中文内存")?.resolvedSymbolIds).toHaveLength(1);
    expect(index.references.find((reference) => reference.target === "来源内存")?.resolvedSymbolIds).toHaveLength(1);
    expect(index.references.some((reference) => reference.kind === "memoryWrite" && reference.target === "type")).toBe(false);
    expect(index.references.find((reference) => reference.target === "flash")?.resolvedSymbolIds).toHaveLength(1);
    expect(index.references.some((reference) => reference.target === "CUSTOM:missingEffect")).toBe(false);
    expect(existsSync(project.marker)).toBe(false);

    const effective = resolveEffective(index, "unit.ini", "core");
    expect(effective.inheritanceOrder).toEqual(["base.template", "unit.ini"]);
    const maxHp = effective.properties.find((property) => property.key.toLocaleLowerCase("en") === "maxhp");
    expect(maxHp?.value).toBe("200");
    expect(maxHp?.overridden.map((entry) => entry.value)).toEqual(["100", "bad"]);
  });

  it("报告原版要求的攻击目标类型缺失", async () => {
    const root = await temporaryDirectory("rwmod-attack-targets-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("attack-targets-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "base.template"),
      [
        "[core]",
        "mass:10",
        "maxHp:100",
        "price:0",
        "radius:10",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(root, "broken.ini"),
      [
        "[core]",
        "name:BrokenAttacker",
        "copyFrom:base.template",
        "[attack]",
        "canAttack:true",
        "canAttackFlyingUnits:true",
        "canAttackLandUnits:true",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(root, "passive.ini"), "[core]\nname:Passive\ncopyFrom:base.template\n", "utf8");

    const result = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    const diagnostics = result.diagnostics.filter(
      (diagnostic) => diagnostic.code === "RWMOD_REQUIRED_ATTACK_TARGET",
    );
    expect(diagnostics.map(({ path, message }) => ({ path, message }))).toEqual([
      {
        path: "broken.ini",
        message: "当 [attack] canAttack:true 时必须定义 canAttackUnderwaterUnits",
      },
    ]);
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === "RWMOD_REQUIRED_UNIT_PROPERTY")).toEqual([]);
  });

  it("报告原版枚举、范围和字段冲突", async () => {
    const root = await temporaryDirectory("rwmod-official-constraints-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("official-constraints-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "broken.ini"),
      [
        "[core]",
        "name:BrokenConstraints",
        "mass:10",
        "maxHp:100",
        "price:0",
        "radius:10",
        "strictLevel:2",
        "[graphics]",
        "image:SHARED:blank.png",
        "teamColoringMode:hueAdd",
        "teamColorsUseHue:true",
        "[movement]",
        "movementType:FLYING",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );

    const codes = new Set(
      (await scanProject(root, { includeOrphanAssetDiagnostics: false })).diagnostics.map(
        (diagnostic) => diagnostic.code,
      ),
    );
    expect(codes).toEqual(new Set(["RWMOD_PROPERTY_CONFLICT", "RWMOD_VALUE_ENUM", "RWMOD_VALUE_RANGE"]));
  });

  it("拒绝把自定义行动名写入动画 onActions", async () => {
    const root = await temporaryDirectory("rwmod-animation-actions-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("animation-actions-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:AnimationActions",
        "mass:10",
        "maxHp:100",
        "price:0",
        "radius:10",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[animation_custom]",
        "onActions:intercept",
        "",
      ].join("\n"),
      "utf8",
    );

    expect(
      (await scanProject(root, { includeOrphanAssetDiagnostics: false })).diagnostics.find(
        (diagnostic) => diagnostic.code === "RWMOD_VALUE_ENUM",
      ),
    ).toMatchObject({
      path: "unit.ini",
      details: { invalidValues: ["intercept"] },
    });
  });

  it("报告原版命名节的必填、依赖与互斥约束", async () => {
    const root = await temporaryDirectory("rwmod-named-section-constraints-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("named-section-constraints-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "broken.ini"),
      [
        "[core]",
        "name:BrokenNamedSections",
        "mass:10",
        "maxHp:100",
        "radius:10",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[projectile_bad]",
        "life:60",
        "lightingEffect:true",
        "targetGround:true",
        "beamImageStart:start.png",
        "instantReuseLast_alsoChangeTurretAim:true",
        "[turret_bad]",
        "x:0",
        "y:0",
        "canShoot:true",
        "canAttack:false",
        "shootDelay:30",
        "slave:true",
        "altProjectile:bad",
        "barrelY:1",
        "size:1",
        "[leg_bad]",
        "x:0",
        "y:0",
        "drawUnderAllUnits:true",
        "drawOverBody:true",
        "[attachment_bad]",
        "x:0",
        "y:0",
        "redirectDamageToParent_shieldOnly:true",
        "lockRotation:true",
        "resetRotationWhenNotAttacking:true",
        "setDrawLayerOnTop:true",
        "setDrawLayerOnBottom:true",
        "",
      ].join("\n"),
      "utf8",
    );

    const relevantCodes = new Set([
      "RWMOD_PROPERTY_CONFLICT",
      "RWMOD_PROPERTY_WRONG_SECTION",
      "RWMOD_REQUIRED_DEPENDENCY",
      "RWMOD_REQUIRED_SECTION_PROPERTY",
    ]);
    const messages = (await scanProject(root, { includeOrphanAssetDiagnostics: false })).diagnostics
      .filter((diagnostic) => relevantCodes.has(diagnostic.code))
      .map((diagnostic) => diagnostic.message);
    expect(messages).toHaveLength(13);
    expect(messages).toEqual(
      expect.arrayContaining([
        "原版 1.15 要求 [projectile_bad] 定义 directDamage 或 areaDamage",
        "[projectile_bad] lightingEffect:true 不能与 targetGround:true 同时使用",
        "[projectile_bad] beamImageStart 要求同时定义 beamImage",
        "[projectile_bad] instantReuseLast_alsoChangeTurretAim:true 要求 instantReuseLast:true",
        "[turret_bad] canShoot 与 canAttack 不能同时定义",
        "[turret_bad] 不读取 shootDelay；炮塔射击间隔请使用 delay",
        "[turret_bad] slave:true 要求定义 attachedTo",
        "[turret_bad] altProjectile 要求定义 altProjectileCondition",
        "[turret_bad] barrelY 与 size 不能同时定义",
        "[leg_bad] drawUnderAllUnits 与 drawOverBody 不能同时为 true",
        "[attachment_bad] redirectDamageToParent_shieldOnly:true 要求 redirectDamageToParent:true",
        "[attachment_bad] lockRotation 与 resetRotationWhenNotAttacking 不能同时为 true",
        "[attachment_bad] setDrawLayerOnTop 与 setDrawLayerOnBottom 不能同时为 true",
      ]),
    );
  });

  it("按最近目录应用 all-units.template，并索引贴花、全局资源和中文标签", async () => {
    const root = await temporaryDirectory("rwmod-all-units-");
    await mkdir(join(root, "units", "nested"), { recursive: true });
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("all-units-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(root, "all-units.template"), "[core]\ndisplayDescription:上级模板\n", "utf8");
    await writeFile(
      join(root, "units", "all-units.template"),
      [
        "[core]",
        "displayDescription:最近模板",
        "[global_resource_kun]",
        "displayName:坤坤币",
        "[action_兑换]",
        "text:兑换",
        "price:kun=10",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(root, "units", "unit.ini"),
      [
        "[core]",
        "name:第一章单位",
        "generation_resources:kun=1",
        "[movement]",
        "reverseSpeedPercentage:1.0",
        "[decal_hud]",
        "image:SHARED:icon_upgrade.png",
        "[action_state]",
        "temporarilyAddTags:黑化",
        'isVisible:if self.tags(includes="黑化")',
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(root, "units", "nested", "unit.ini"), "[core]\nname:嵌套单位\n", "utf8");
    await writeFile(join(root, "root.ini"), "[core]\nname:根单位\n", "utf8");

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "decal", name: "hud", path: "units/unit.ini" }),
        expect.objectContaining({ kind: "resource", name: "kun", path: "units/all-units.template" }),
        expect.objectContaining({ kind: "tag", name: "黑化" }),
      ]),
    );

    const tagReferences = index.references.filter((reference) => reference.kind === "tagUse");
    expect(tagReferences.filter((reference) => reference.target === "黑化")).toHaveLength(2);
    expect(tagReferences.every((reference) => reference.resolvedSymbolIds.length === 1)).toBe(true);
    expect(tagReferences.some((reference) => reference.target === "1.0")).toBe(false);
    expect(
      index.references.find((reference) => reference.kind === "resourceUse" && reference.target === "kun")
        ?.resolvedSymbolIds,
    ).toHaveLength(1);

    const local = resolveEffective(index, "units/unit.ini", "core");
    expect(local.inheritanceOrder).toEqual(["units/all-units.template", "units/unit.ini"]);
    expect(local.properties.find((property) => property.key === "displayDescription")?.value).toBe("最近模板");

    const nested = resolveEffective(index, "units/nested/unit.ini", "core");
    expect(nested.inheritanceOrder).toEqual(["units/all-units.template", "units/nested/unit.ini"]);
    expect(nested.properties.find((property) => property.key === "displayDescription")?.value).toBe("最近模板");

    const rootUnit = resolveEffective(index, "root.ini", "core");
    expect(rootUnit.inheritanceOrder).toEqual(["all-units.template", "root.ini"]);
    expect(rootUnit.properties.find((property) => property.key === "displayDescription")?.value).toBe("上级模板");
  });

  it("只在单位的有效继承链中解析自定义资源", async () => {
    const root = await temporaryDirectory("rwmod-resource-scope-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("resource-scope-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "resource.template"),
      "[global_resource_capacity]\ndisplayName:容量\n",
      "utf8",
    );
    await writeFile(
      join(root, "consumer.ini"),
      "[core]\nname:Consumer\nborrowResourcesWhileAlive:credits=1,capacity=1\n",
      "utf8",
    );

    const unrelated = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(unrelated.diagnostics.filter((item) => item.code === "RWMOD_RESOURCE_UNKNOWN")).toMatchObject([
      { path: "consumer.ini", details: { target: "capacity", entryPaths: ["consumer.ini"] } },
    ]);
    expect(
      unrelated.references.find((reference) => reference.kind === "resourceUse" && reference.target === "credits"),
    ).toEqual(expect.objectContaining({ external: true }));

    await writeFile(
      join(root, "consumer.ini"),
      "[core]\nname:Consumer\ncopyFrom:resource.template\nborrowResourcesWhileAlive:credits=1,capacity=1\n",
      "utf8",
    );
    const inherited = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(inherited.diagnostics.some((item) => item.code === "RWMOD_RESOURCE_UNKNOWN")).toBe(false);
    expect(
      inherited.references.find((reference) => reference.kind === "resourceUse" && reference.target === "capacity")
        ?.resolvedSymbolIds,
    ).toHaveLength(1);
  });

  it("不把资源表达式中的 LogicBoolean 命名参数当成资源", async () => {
    const root = await temporaryDirectory("rwmod-resource-arguments-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("resource-arguments-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:ResourceArguments",
        "[resource_charge]",
        "displayName:充能",
        "[hiddenAction_copy]",
        "setResourcesWithLogic:charge=nearestUnit(withinRange=10,withTag='provider',relation='own').resource(type='charge')",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.references.filter((reference) => reference.kind === "resourceUse").map(({ target }) => target))
      .toEqual(["charge"]);
  });

  it("按自身继承链解析未被单位引用的模板资源", async () => {
    const root = await temporaryDirectory("rwmod-orphan-resource-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("orphan-resource-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "orphan.template"),
      "[resource_charge]\ndisplayName:充能\n[hiddenAction_fill]\naddResources:charge=1\n",
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.diagnostics.some((item) => item.code === "RWMOD_RESOURCE_UNKNOWN")).toBe(false);
    expect(
      index.references.find((reference) => reference.kind === "resourceUse" && reference.target === "charge")
        ?.resolvedSymbolIds,
    ).toHaveLength(1);
  });

  it("拒绝上级目录越界", async () => {
    const project = await createSyntheticProject();
    await expect(resolveInsideRoot(project.root, "../escape.ini", { allowMissing: true })).rejects.toThrow(
      "越过模组根目录",
    );
  });

  it("报告符号链接逃逸", async () => {
    const project = await createSyntheticProject();
    const link = join(project.root, "escape.ini");
    try {
      await symlink(process.execPath, link, "file");
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code === "EPERM") return;
      throw error;
    }
    const index = await scanProject(project.root);
    expect(index.diagnostics.some((item) => item.code === "RWMOD_SYMLINK_ESCAPE")).toBe(true);
  });
});

describe("事务式变更与历史", () => {
  let knowledgeWorkspace = "";
  const previousKnowledgeRoot = process.env["RWMOD_KNOWLEDGE_ROOT"];
  const previousKnowledgeDatabase = process.env["RWMOD_KNOWLEDGE_DATABASE"];

  beforeAll(async () => {
    knowledgeWorkspace = await mkdtemp(join(tmpdir(), "rwmod-core-knowledge-"));
    const knowledgeRoot = join(knowledgeWorkspace, "knowledge");
    const codeTableRoot = join(knowledgeRoot, "rustedwarfare-rwmod");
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
      writeFile(join(tables, "code.json"), `${JSON.stringify({ name: "代码", data: [{
        code: "maxHp",
        translate: "生命值",
        description: "单位生命值",
        type: "integer",
        section: "core",
        addVersion: 1,
        removeVersion: -1,
        demo: "maxHp: 100",
      }] })}\n`, "utf8"),
      writeFile(join(tables, "section.json"), `${JSON.stringify({
        name: "分区",
        data: [{ code: "core", translate: "核心", needName: false }],
      })}\n`, "utf8"),
      writeFile(join(tables, "value_type.json"), `${JSON.stringify({
        name: "值类型",
        data: [{ name: "整数", type: "integer" }],
      })}\n`, "utf8"),
      writeFile(join(tables, "game_version.json"), `${JSON.stringify({
        name: "版本",
        data: [{ versionName: "1.15", versionNumber: 1 }],
      })}\n`, "utf8"),
      writeFile(join(tables, "chain_inspection.json"), '{"name":"链式检查","data":[]}\n', "utf8"),
    ]);
    process.env["RWMOD_KNOWLEDGE_ROOT"] = knowledgeRoot;
    process.env["RWMOD_KNOWLEDGE_DATABASE"] = join(knowledgeRoot, "rwmod.db");
  });

  afterAll(async () => {
    if (previousKnowledgeRoot === undefined) delete process.env["RWMOD_KNOWLEDGE_ROOT"];
    else process.env["RWMOD_KNOWLEDGE_ROOT"] = previousKnowledgeRoot;
    if (previousKnowledgeDatabase === undefined) delete process.env["RWMOD_KNOWLEDGE_DATABASE"];
    else process.env["RWMOD_KNOWLEDGE_DATABASE"] = previousKnowledgeDatabase;
    if (knowledgeWorkspace.startsWith(tmpdir())) {
      await rm(knowledgeWorkspace, { recursive: true, force: true });
    }
  });

  it("成功应用属性编辑并可从事务历史恢复", async () => {
    const project = await createSyntheticProject();
    await enableWrite(project.root);
    const before = await scanProject(project.root);
    const plan = createChangePlan(before, {
      intent: "补充单位质量",
      operations: [
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "4000", occurrence: 1 },
      ],
    });
    const result = await applyChangePlan(project.root, plan);
    expect(result.applied).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(await readFile(join(project.root, "unit.ini"), "utf8")).toContain("mass:4000");
    expect((await listHistory(project.root)).map((item) => item.transactionId)).toContain(result.transactionId);

    const restored = await restoreHistoryTransaction(project.root, result.transactionId);
    expect(restored.safetySnapshotId).not.toBe(result.transactionId);
    expect(await readFile(join(project.root, "unit.ini"), "utf8")).not.toContain("mass:4000");
  });

  it("按有效 footprint 自动对齐建筑实体偏移", async () => {
    const root = await temporaryDirectory("rwmod-align-building-");
    const config = { ...createDefaultProjectConfig("align-building-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "building.ini"),
      [
        "[core]",
        "name:测试建筑",
        "mass:1000",
        "maxHp:1000",
        "radius:30",
        "footprint:-2,-1,1,2",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:BUILDING",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );

    const before = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(before.diagnostics.filter((item) => item.code === "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH"))
      .toHaveLength(2);
    const plan = createChangePlan(before, {
      intent: "自动对齐建筑实体和建筑框",
      operations: [{ kind: "alignBuildingFootprint", path: "building.ini" }],
    });
    const result = await applyChangePlan(root, plan);
    expect(result.applied).toBe(true);
    expect(result.regressions).toEqual([]);
    expect(await readFile(join(root, "building.ini"), "utf8")).toContain(
      "buildingToFootprintOffsetX:0\nbuildingToFootprintOffsetY:20\n",
    );
    expect((await scanProject(root, { includeOrphanAssetDiagnostics: false })).diagnostics
      .some((item) => item.code === "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH")).toBe(false);
  });

  it("拒绝无权限与哈希被篡改的计划", async () => {
    const project = await createSyntheticProject();
    const readOnlyIndex = await scanProject(project.root);
    const readOnlyPlan = createChangePlan(readOnlyIndex, {
      intent: "不应写入",
      operations: [
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "1", occurrence: 1 },
      ],
    });
    await expect(applyChangePlan(project.root, readOnlyPlan)).rejects.toThrow("permissions.write=false");
    await expect(applyChangePlan(project.root, readOnlyPlan, { authorizedPlanHash: "0".repeat(64) }))
      .rejects.toThrow("permissions.write=false");
    expect((await applyChangePlan(project.root, readOnlyPlan, { authorizedPlanHash: readOnlyPlan.planHash })).applied)
      .toBe(true);

    await enableWrite(project.root);
    const writableIndex = await scanProject(project.root);
    const valid = createChangePlan(writableIndex, {
      intent: "验证计划哈希",
      operations: [
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "1", occurrence: 1 },
      ],
    });
    await expect(applyChangePlan(project.root, { ...valid, intent: "被篡改" })).rejects.toThrow("计划哈希无效");
  });

  it("拒绝只开启持久写权限而不执行实际编辑", async () => {
    const project = await createSyntheticProject();
    const before = await scanProject(project.root);
    const plan = createChangePlan(before, {
      intent: "只开启持久写权限",
      operations: [{ kind: "enableWritePermission" }],
    });

    await expect(applyChangePlan(project.root, plan, { authorizedPlanHash: plan.planHash }))
      .rejects.toThrow("必须与至少一个实际编辑操作同计划");
    expect((await scanProject(project.root)).config.permissions.write).toBe(false);
  });

  it("一次授权后持久开放项目写权限", async () => {
    const project = await createSyntheticProject();
    const before = await scanProject(project.root);
    const firstPlan = createChangePlan(before, {
      intent: "开启持续写权限并修改单位",
      operations: [
        { kind: "enableWritePermission" },
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "10", occurrence: 1 },
      ],
    });

    await expect(applyChangePlan(project.root, firstPlan)).rejects.toThrow("permissions.write=false");
    expect((await applyChangePlan(project.root, firstPlan, { authorizedPlanHash: firstPlan.planHash })).applied)
      .toBe(true);
    const config = JSON.parse(await readFile(join(project.root, "rwmod.config.json"), "utf8")) as {
      permissions: { write: boolean };
    };
    expect(config.permissions.write).toBe(true);

    const writable = await scanProject(project.root);
    const nextPlan = createChangePlan(writable, {
      intent: "继续修改单位",
      operations: [
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "20", occurrence: 1 },
      ],
    });
    expect((await applyChangePlan(project.root, nextPlan)).applied).toBe(true);
  });

  it("首次授权支持项目配置位于 modRoot 外层", async () => {
    const projectDirectory = await temporaryDirectory("rwmod-nested-permission-");
    const modRoot = join(projectDirectory, "mod");
    await mkdir(modRoot);
    const config = { ...createDefaultProjectConfig("nested-permission"), modRoot: "mod" };
    await writeFile(
      join(projectDirectory, "rwmod.config.json"),
      `${JSON.stringify(config, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(modRoot, "unit.ini"),
      "[core]\nname:nested_unit\nmass:10\nmaxHp:100\nprice:0\nradius:5\n",
      "utf8",
    );
    const before = await scanProject(projectDirectory);
    const plan = createChangePlan(before, {
      intent: "验证外层配置首次授权",
      operations: [
        { kind: "enableWritePermission" },
        { kind: "setProperty", path: "unit.ini", section: "core", key: "mass", value: "20", occurrence: 1 },
      ],
    });

    const result = await applyChangePlan(projectDirectory, plan, { authorizedPlanHash: plan.planHash });
    expect(result).toMatchObject({ applied: true, rolledBack: false });
    expect(await readFile(join(modRoot, "unit.ini"), "utf8")).toContain("mass:20");
    expect(JSON.parse(await readFile(join(projectDirectory, "rwmod.config.json"), "utf8")))
      .toMatchObject({ permissions: { write: true } });
    expect((await listHistory(modRoot))[0]?.entries.map((entry) => entry.path))
      .toEqual(["rwmod.config.json", "unit.ini"]);

    const restored = await restoreHistoryTransaction(projectDirectory, result.transactionId);
    expect(restored.restoredTransactionId).toBe(result.transactionId);
    expect(await readFile(join(modRoot, "unit.ini"), "utf8")).toContain("mass:10");
    expect(JSON.parse(await readFile(join(projectDirectory, "rwmod.config.json"), "utf8")))
      .toMatchObject({ permissions: { write: false } });
  });

  it("新增类型错误时自动回滚并保留失败事务", async () => {
    const project = await createSyntheticProject();
    await enableWrite(project.root);
    const beforeBytes = await readFile(join(project.root, "unit.ini"));
    const before = await scanProject(project.root);
    const plan = createChangePlan(before, {
      intent: "故意触发回滚",
      operations: [
        {
          kind: "setProperty",
          path: "unit.ini",
          section: "core",
          key: "isVisible",
          value: "不是布尔值",
          occurrence: 1,
        },
      ],
    });
    const result = await applyChangePlan(project.root, plan);
    expect(result.applied).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.regressions.some((item) => item.code === "RWMOD_TYPE_BOOLEAN")).toBe(true);
    expect(await readFile(join(project.root, "unit.ini"))).toEqual(beforeBytes);
    expect((await scanProject(project.root)).projectHash).toBe(before.projectHash);
    expect((await listHistory(project.root)).some((item) => item.transactionId === result.transactionId)).toBe(true);
  });

  it("跨文件实体重命名会同步节定义与引用", async () => {
    const root = await temporaryDirectory("rwmod-rename-");
    const config = { ...createDefaultProjectConfig("rename-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:RenameUnit",
        "mass:10",
        "maxHp:100",
        "radius:10",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[projectile_old]",
        "directDamage:10",
        "life:60",
        "[turret_main]",
        "x:0",
        "y:0",
        "projectile:old",
        "",
      ].join("\n"),
      "utf8",
    );
    const before = await scanProject(root);
    const plan = createChangePlan(before, {
      intent: "重命名弹射体",
      operations: [
        {
          kind: "renameEntity",
          entity: "projectile",
          oldName: "old",
          newName: "new",
          updateReferences: true,
        },
      ],
      metadata: { explicitActions: ["bulkRename"] },
    });
    const result = await applyChangePlan(root, plan);
    expect(result.applied).toBe(true);
    const source = await readFile(join(root, "unit.ini"), "utf8");
    expect(source).toContain("[projectile_new]");
    expect(source).toContain("projectile:new");
    expect(source).not.toContain("projectile:old");
  });

  it("把无前缀 Unit 引用解析为本地符号，并在单位重命名时跨文件更新", async () => {
    const root = await temporaryDirectory("rwmod-unit-rename-");
    const config = { ...createDefaultProjectConfig("unit-rename-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "target.ini"), "[core]\nname:TargetUnit\n", "utf8");
    await writeFile(
      join(root, "caller.ini"),
      "[core]\nname:Caller\nconvertTo:TargetUnit\nspawnUnits:TargetUnit*2, CORE:builder\n",
      "utf8",
    );

    const before = await scanProject(root);
    const localReferences = before.references.filter(
      (reference) => reference.kind === "unitRef" && reference.target === "TargetUnit",
    );
    expect(localReferences).toHaveLength(2);
    expect(localReferences.every((reference) => !reference.external && reference.resolvedSymbolIds.length === 1)).toBe(true);
    expect(
      before.references.find((reference) => reference.kind === "unitRef" && reference.target === "builder"),
    ).toEqual(expect.objectContaining({ external: true }));

    const plan = createChangePlan(before, {
      intent: "重命名本地单位",
      operations: [
        {
          kind: "renameEntity",
          entity: "unit",
          oldName: "TargetUnit",
          newName: "RenamedUnit",
          updateReferences: true,
        },
      ],
      metadata: { explicitActions: ["bulkRename"] },
    });
    expect((await applyChangePlan(root, plan)).applied).toBe(true);
    expect(await readFile(join(root, "target.ini"), "utf8")).toContain("name:RenamedUnit");
    const caller = await readFile(join(root, "caller.ini"), "utf8");
    expect(caller).toContain("convertTo:RenamedUnit");
    expect(caller).toContain("spawnUnits:RenamedUnit*2, CORE:builder");
  });

  it("重命名 attachment 时同步节继承引用", async () => {
    const root = await temporaryDirectory("rwmod-attachment-rename-");
    const config = { ...createDefaultProjectConfig("attachment-rename-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:AttachmentHost\n[hiddenAction_filter]\nattachments_onlyOnSlots:base\n[attachment_base]\nx:0\ny:0\n[attachment_child]\n@copyFromSection:attachment_base\nx:1\ny:1\n",
      "utf8",
    );

    const before = await scanProject(root);
    const plan = createChangePlan(before, {
      intent: "重命名附件槽",
      operations: [{
        kind: "renameEntity",
        entity: "attachment",
        oldName: "base",
        newName: "root",
        updateReferences: true,
      }],
      metadata: { explicitActions: ["bulkRename"] },
    });
    expect((await applyChangePlan(root, plan)).applied).toBe(true);
    const source = await readFile(join(root, "unit.ini"), "utf8");
    expect(source).toContain("[attachment_root]");
    expect(source).toContain("@copyFromSection:attachment_root");
    expect(source).toContain("attachments_onlyOnSlots:root");
  });

  it("索引 Unit、Action、Effect、Animation、Resource、Tag、Memory、copyFrom 和 attachment 引用", async () => {
    const root = await temporaryDirectory("rwmod-symbol-kinds-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("symbol-kinds-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(root, "base.template"), "[core]\nname:Base\n", "utf8");
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:SymbolHost",
        "copyFrom:base.template",
        "tags:case_tag",
        "defineUnitMemory:number charge",
        "setUnitMemory:charge = memory.charge + 1",
        "convertTo:Base",
        "spawnUnits:Base",
        "generation_resources:charge=1",
        "[action_upgrade]",
        "text:升级",
        "whenBuilding_playAnimation:spin",
        "[effect_flash]",
        "priority:high",
        "[animation_spin]",
        "onActions:created",
        "[resource_charge]",
        "displayName:充能",
        "[projectile_bolt]",
        "life:10",
        "directDamage:1",
        "explodeEffect:CUSTOM:flash",
        "[attachment_slot_base]",
        "x:0",
        "y:0",
        "redirectDamageToParent:true",
        "[attachment_slot_middle]",
        "@copyFromSection:attachment_slot_base",
        "y:1",
        "[attachment_slot]",
        "x:2",
        "@copyFromSection:attachment_slot_middle",
        "onCreateSpawnUnitOf:Base",
        'isVisible:if self.tags(includes="case_tag")',
        "[hiddenAction_slots]",
        "attachments_onlyOnSlots:slot",
        "attachments_addNewUnits:Base",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.symbols).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "unit", name: "SymbolHost" }),
      expect.objectContaining({ kind: "unit", name: "Base" }),
      expect.objectContaining({ kind: "action", name: "upgrade" }),
      expect.objectContaining({ kind: "effect", name: "flash" }),
      expect.objectContaining({ kind: "animation", name: "spin" }),
      expect.objectContaining({ kind: "resource", name: "charge" }),
      expect.objectContaining({ kind: "tag", name: "case_tag" }),
      expect.objectContaining({ kind: "memory", name: "charge" }),
      expect.objectContaining({ kind: "attachment", name: "slot" }),
    ]));
    expect(index.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "fileInherits", target: "base.template", targetKind: "file" }),
      expect.objectContaining({ kind: "unitRef", target: "Base", targetKind: "unit" }),
      expect.objectContaining({ kind: "entityRef", target: "flash", targetKind: "effect" }),
      expect.objectContaining({ kind: "entityRef", target: "spin", targetKind: "animation" }),
      expect.objectContaining({ kind: "resourceUse", target: "charge", targetKind: "resource" }),
      expect.objectContaining({ kind: "tagUse", target: "case_tag", targetKind: "tag" }),
      expect.objectContaining({ kind: "memoryRead", target: "charge", targetKind: "memory" }),
      expect.objectContaining({ kind: "memoryWrite", target: "charge", targetKind: "memory" }),
      expect.objectContaining({ kind: "sectionInherits", target: "slot_middle", targetKind: "attachment" }),
      expect.objectContaining({ kind: "entityRef", target: "slot", targetKind: "attachment" }),
      expect.objectContaining({ kind: "unitRef", propertyKey: "onCreateSpawnUnitOf", target: "Base", targetKind: "unit" }),
      expect.objectContaining({ kind: "unitRef", propertyKey: "attachments_addNewUnits", target: "Base", targetKind: "unit" }),
    ]));

    const attachment = resolveEffective(index, "unit.ini", "attachment_slot");
    expect(Object.fromEntries(attachment.properties.map((property) => [property.key, property.value]))).toMatchObject({
      x: "2",
      y: "1",
      redirectDamageToParent: "true",
    });
    expect(attachment.properties.find((property) => property.key === "x")?.overridden.map((item) => item.value)).toEqual(["0"]);
  });

  it("创建单位，并以明确操作删除属性", async () => {
    const root = await temporaryDirectory("rwmod-create-delete-");
    const config = { ...createDefaultProjectConfig("create-delete-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "all-units.template"),
      [
        "[core]",
        "mass:1",
        "maxHp:1",
        "price:0",
        "radius:1",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(root, "existing.ini"),
      [
        "[core]",
        "name:Existing",
        "mass:10",
        "maxHp:100",
        "radius:10",
        "displayText:Existing",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "",
      ].join("\n"),
      "utf8",
    );

    const beforeCreate = await scanProject(root);
    const createPlan = createChangePlan(beforeCreate, {
      intent: "创建新单位",
      operations: [
        {
          kind: "createUnit",
          path: "units/new.ini",
          unitName: "NewUnit",
          properties: { maxHp: "250", mass: "20" },
        },
        {
          kind: "createUnit",
          path: "units/clone.ini",
          unitName: "Clone",
          templatePath: "existing.ini",
          properties: { maxHp: "500", "graphics.total_frames": "1" },
        },
      ],
    });
    expect((await applyChangePlan(root, createPlan)).applied).toBe(true);
    const created = await readFile(join(root, "units", "new.ini"), "utf8");
    expect(created).toBe("[core]\nname:NewUnit\nmass:20\nmaxHp:250\n");
    const template = await readFile(join(root, "existing.ini"), "utf8");
    expect(await readFile(join(root, "units", "clone.ini"), "utf8")).toBe(template
      .replace("name:Existing", "name:Clone").replace("maxHp:100", "maxHp:500").replace("[movement]", "total_frames:1\n[movement]"));
    const afterCreate = await scanProject(root);
    expect(afterCreate.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);

    const beforeDelete = await scanProject(root);
    const removePlan = createChangePlan(beforeDelete, {
      intent: "删除显示属性",
      operations: [
        { kind: "removeProperty", path: "existing.ini", section: "core", key: "displayText", occurrence: 1 },
      ],
    });
    expect((await applyChangePlan(root, removePlan)).applied).toBe(true);
    expect(await readFile(join(root, "existing.ini"), "utf8")).not.toContain("displayText:Existing");
  });

  it("按原始哈希删除无引用源码并从事务快照完整恢复", async () => {
    const root = await temporaryDirectory("rwmod-delete-config-");
    const config = { ...createDefaultProjectConfig("delete-config-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const content = "[core]\nname:Obsolete\nmass:1\nmaxHp:1\nprice:0\nradius:1\n";
    await writeFile(join(root, "obsolete.ini"), content, "utf8");

    const before = await scanProject(root);
    const source = before.configFiles.find((file) => file.path === "obsolete.ini");
    expect(source).toBeDefined();
    const plan = createChangePlan(before, {
      intent: "删除废弃单位源码",
      operations: [{
        kind: "deleteConfigFile",
        path: "obsolete.ini",
        expectedHash: source?.contentHash ?? "",
      }],
    });
    const result = await applyChangePlan(root, plan);
    expect(result).toMatchObject({ applied: true, rolledBack: false, changedPaths: ["obsolete.ini"] });
    expect(existsSync(join(root, "obsolete.ini"))).toBe(false);

    const restored = await restoreHistoryTransaction(root, result.transactionId);
    expect(restored.restoredTransactionId).toBe(result.transactionId);
    expect(await readFile(join(root, "obsolete.ini"), "utf8")).toBe(content);
  });

  it("拒绝哈希失效或仍有有效引用的源码删除", async () => {
    const root = await temporaryDirectory("rwmod-delete-config-guard-");
    const config = { ...createDefaultProjectConfig("delete-config-guard-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "base.template"), "[core]\nmass:1\n", "utf8");
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\ncopyFrom:base.template\nmaxHp:1\nprice:0\nradius:1\n",
      "utf8",
    );

    const before = await scanProject(root);
    const source = before.configFiles.find((file) => file.path === "base.template");
    expect(source).toBeDefined();
    const stale = createChangePlan(before, {
      intent: "拒绝过期删除计划",
      operations: [{ kind: "deleteConfigFile", path: "base.template", expectedHash: "0".repeat(64) }],
    });
    await expect(applyChangePlan(root, stale)).rejects.toThrow("原始哈希不匹配");

    const referenced = createChangePlan(before, {
      intent: "拒绝删除仍被继承的模板",
      operations: [{
        kind: "deleteConfigFile",
        path: "base.template",
        expectedHash: source?.contentHash ?? "",
      }],
    });
    await expect(applyChangePlan(root, referenced)).rejects.toThrow("有效跨文件引用");
    expect(await readFile(join(root, "base.template"), "utf8")).toBe("[core]\nmass:1\n");
  });

  it("原子回融目录模板并保持所有单位有效配置等价", async () => {
    const root = await temporaryDirectory("rwmod-inline-directory-template-");
    const config = { ...createDefaultProjectConfig("inline-directory-template-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(
      join(root, "all-units.template"),
      "[core]\nmass:10\nmaxHp:100\nprice:5\nradius:6\n[graphics]\nimage:SHARED:blank.png\n",
      "utf8",
    );
    await writeFile(join(root, "first.ini"), "[core]\nname:First\nmass:20\n", "utf8");
    await writeFile(join(root, "second.ini"), "[core]\nname:Second\n", "utf8");
    await writeFile(
      join(root, "nested", "all-units.template"),
      "[core]\nmass:30\nmaxHp:300\nprice:0\nradius:8\n",
      "utf8",
    );
    const nestedContent = "[core]\nname:Nested\n";
    await writeFile(join(root, "nested", "nested.ini"), nestedContent, "utf8");

    const before = await scanProject(root);
    const template = before.configFiles.find((file) => file.path === "all-units.template");
    expect(template).toBeDefined();
    const effectiveBefore = new Map(["first.ini", "second.ini", "nested/nested.ini"].map((path) => [
      path,
      resolveEffective(before, path).properties.map(({ section, key, value }) => ({ section, key, value })),
    ]));
    expect(() => createChangePlan(before, {
      intent: "缺少高风险授权的目录模板回融",
      operations: [{
        kind: "inlineDirectoryTemplate",
        path: "all-units.template",
        expectedHash: template?.contentHash ?? "",
      }],
    })).toThrow("globalTemplate");
    expect(() => createChangePlan(before, {
      intent: "拒绝把原子回融与其他编辑混用",
      metadata: { explicitActions: ["globalTemplate"] },
      operations: [
        {
          kind: "inlineDirectoryTemplate",
          path: "all-units.template",
          expectedHash: template?.contentHash ?? "",
        },
        { kind: "setProperty", path: "first.ini", section: "core", key: "radius", value: "7", occurrence: 1 },
      ],
    })).toThrow("唯一原子操作");

    const plan = createChangePlan(before, {
      intent: "把根目录模板回融到全部直接消费者",
      metadata: { explicitActions: ["globalTemplate"] },
      operations: [{
        kind: "inlineDirectoryTemplate",
        path: "all-units.template",
        expectedHash: template?.contentHash ?? "",
      }],
    });
    const result = await applyChangePlan(root, plan);
    expect(result).toMatchObject({
      applied: true,
      rolledBack: false,
      changedPaths: ["all-units.template", "first.ini", "second.ini"],
    });
    expect(existsSync(join(root, "all-units.template"))).toBe(false);
    expect(await readFile(join(root, "nested", "nested.ini"), "utf8")).toBe(nestedContent);
    expect(await readFile(join(root, "first.ini"), "utf8")).toContain("mass:20");

    const after = await scanProject(root);
    for (const [path, properties] of effectiveBefore) {
      expect(resolveEffective(after, path).properties.map(({ section, key, value }) => ({ section, key, value })))
        .toEqual(properties);
    }
  });

  it("拒绝回融仍被显式引用的目录模板", async () => {
    const root = await temporaryDirectory("rwmod-inline-directory-template-reference-");
    const config = { ...createDefaultProjectConfig("inline-directory-reference-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "all-units.template"), "[core]\nmass:1\n", "utf8");
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\ncopyFrom:all-units.template\nmaxHp:1\nprice:0\nradius:1\n",
      "utf8",
    );
    const before = await scanProject(root);
    const template = before.configFiles.find((file) => file.path === "all-units.template");
    const plan = createChangePlan(before, {
      intent: "拒绝回融显式引用模板",
      metadata: { explicitActions: ["globalTemplate"] },
      operations: [{
        kind: "inlineDirectoryTemplate",
        path: "all-units.template",
        expectedHash: template?.contentHash ?? "",
      }],
    });
    await expect(applyChangePlan(root, plan)).rejects.toThrow("显式引用");
    expect(existsSync(join(root, "all-units.template"))).toBe(true);
  });

  it("只允许清理确实为空的命名节", async () => {
    const root = await temporaryDirectory("rwmod-remove-empty-section-");
    const config = { ...createDefaultProjectConfig("remove-empty-section-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "unit.ini"), "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n[hiddenAction_old]\n[hiddenAction_live]\nautoTrigger:true\n", "utf8");
    const before = await scanProject(root);
    const plan = createChangePlan(before, {
      intent: "清理空行动节",
      operations: [{ kind: "removeEmptySection", path: "unit.ini", section: "hiddenAction_old" }],
    });
    expect((await applyChangePlan(root, plan)).applied).toBe(true);
    expect(await readFile(join(root, "unit.ini"), "utf8")).not.toContain("[hiddenAction_old]");

    const after = await scanProject(root);
    const denied = createChangePlan(after, {
      intent: "拒绝删除非空节",
      operations: [{ kind: "removeEmptySection", path: "unit.ini", section: "hiddenAction_live" }],
    });
    await expect(applyChangePlan(root, denied)).rejects.toThrow("不是空节");
  });

  it("原子创建和重命名 Effect 小节并保留注释", async () => {
    const root = await temporaryDirectory("rwmod-effect-section-");
    const config = { ...createDefaultProjectConfig("effect-section-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "unit.ini"), "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n\n[effect_old]\n# 保留\nlife:30\n\n[effect_old]\nalpha:0.5\n", "utf8");
    const before = await scanProject(root);
    const plan = createChangePlan(before, {
      intent: "维护 Effect 小节",
      operations: [
        { kind: "renameSection", path: "unit.ini", section: "effect_old", newSection: "effect_new" },
        { kind: "setProperty", path: "unit.ini", section: "effect_new", key: "life", value: "60", occurrence: 1 },
        { kind: "createSection", path: "unit.ini", section: "effect_empty" },
      ],
    });
    expect((await applyChangePlan(root, plan)).applied).toBe(true);
    expect(await readFile(join(root, "unit.ini"), "utf8")).toBe("[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n\n[effect_new]\n# 保留\nlife:60\n\n[effect_new]\nalpha:0.5\n\n[effect_empty]\n");
  });

  it("拒绝新增空执行节和用动作冷却节流自动触发", async () => {
    const root = await temporaryDirectory("rwmod-empty-action-");
    const config = { ...createDefaultProjectConfig("empty-action-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n[hiddenAction_empty]\n[graphics]\nimage:SHARED:blank.png\n[movement]\nmovementType:NONE\n[attack]\ncanAttack:false\n",
      "utf8",
    );

    const index = await scanProject(root);
    expect(index.diagnostics).toContainEqual(expect.objectContaining({
      code: "RWMOD_EMPTY_SECTION",
      path: "unit.ini",
      severity: "warning",
      engineFatal: false,
    }));
    await expect(validateChangeOperationsAgainstKnowledge(index, [
      { kind: "setProperty", path: "unit.ini", section: "hiddenAction_tick", key: "autoTrigger", value: "true", occurrence: 1 },
      { kind: "setProperty", path: "unit.ini", section: "hiddenAction_tick", key: "addActionCooldownTime", value: "1s", occurrence: 1 },
    ])).rejects.toThrow("autoTriggerCooldownTime");

    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n[hiddenAction_tick]\nautoTrigger:true\naddActionCooldownTime:1s\n[graphics]\nimage:SHARED:blank.png\n[movement]\nmovementType:NONE\n[attack]\ncanAttack:false\n",
      "utf8",
    );
    expect((await scanProject(root)).diagnostics).toContainEqual(expect.objectContaining({
      code: "RWMOD_AUTOTRIGGER_ACTION_COOLDOWN",
      path: "unit.ini",
      severity: "error",
      engineFatal: false,
    }));

    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n[hiddenAction_tick]\nautoTrigger:true\naddActionCooldownTime:1s\naddActionCooldownApplyToActions:target\n[graphics]\nimage:SHARED:blank.png\n[movement]\nmovementType:NONE\n[attack]\ncanAttack:false\n",
      "utf8",
    );
    expect((await scanProject(root)).diagnostics).not.toContainEqual(expect.objectContaining({
      code: "RWMOD_AUTOTRIGGER_ACTION_COOLDOWN",
    }));

    await writeFile(
      join(root, "unit.ini"),
      "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n[action_tick]\nautoTrigger:true\naddActionCooldownTime:1s\n[graphics]\nimage:SHARED:blank.png\n[movement]\nmovementType:NONE\n[attack]\ncanAttack:false\n",
      "utf8",
    );
    expect((await scanProject(root)).diagnostics).not.toContainEqual(expect.objectContaining({
      code: "RWMOD_AUTOTRIGGER_ACTION_COOLDOWN",
    }));
  });

  it("按引擎加载行为分级空节并抑制继承占位", async () => {
    const root = await temporaryDirectory("rwmod-empty-section-severity-");
    await writeFile(
      join(root, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("empty-section-severity-test"), null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(root, "all-units.template"),
      "[hiddenAction_inherited]\nautoTrigger:false\n",
      "utf8",
    );
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:Unit",
        "mass:1",
        "maxHp:100",
        "price:0",
        "radius:5",
        "[hiddenAction_inherited]",
        "[hiddenAction_duplicate]",
        "autoTrigger:false",
        "[hiddenAction_duplicate]",
        "[hiddenAction_unique]",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(root, "broken.ini"), "[core\n", "utf8");

    const diagnostics = (await scanProject(root)).diagnostics;
    const empty = diagnostics.filter((diagnostic) => diagnostic.code === "RWMOD_EMPTY_SECTION");
    expect(empty).toEqual(expect.arrayContaining([
      expect.objectContaining({
        severity: "info",
        engineFatal: false,
        details: expect.objectContaining({ section: "hiddenAction_duplicate" }),
      }),
      expect.objectContaining({
        severity: "warning",
        engineFatal: false,
        details: expect.objectContaining({ section: "hiddenAction_unique" }),
      }),
    ]));
    expect(empty).not.toContainEqual(expect.objectContaining({
      details: expect.objectContaining({ section: "hiddenAction_inherited" }),
    }));
    expect(diagnostics).toContainEqual(expect.objectContaining({
      code: "RWPARSE002",
      severity: "error",
      engineFatal: false,
      path: "broken.ini",
    }));
  });

  it("知识门禁返回计划可记录的 specId", async () => {
    const root = await temporaryDirectory("rwmod-knowledge-evidence-");
    const config = { ...createDefaultProjectConfig("knowledge-evidence-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "unit.ini"), "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n", "utf8");
    const plan = await prepareChangePlan(await scanProject(root), {
      intent: "提高单位生命值",
      operations: [
        { kind: "setProperty", path: "unit.ini", section: "core", key: "maxHp", value: "200", occurrence: 1 },
      ],
      metadata: { knowledgeEvidence: [{ forged: true }] },
    });
    expect(plan.metadata["knowledgeEvidence"]).toContainEqual(expect.objectContaining({
      section: "core",
      key: "maxHp",
      specIds: expect.arrayContaining([expect.stringContaining(":core.maxHp")]),
    }));
    expect(plan.metadata["knowledgeEvidence"]).not.toContainEqual({ forged: true });
  });

  it("跨文件事件改造自动携带内置项目证据且不依赖 CodeGraph", async () => {
    const root = await temporaryDirectory("rwmod-complex-evidence-");
    const config = { ...createDefaultProjectConfig("complex-evidence-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const unit = "[core]\nname:Unit\nmass:1\nmaxHp:100\nprice:0\nradius:5\n";
    await writeFile(join(root, "sender.ini"), unit, "utf8");
    await writeFile(join(root, "receiver.ini"), unit.replace("name:Unit", "name:Receiver"), "utf8");
    const index = await scanProject(root);
    const operations = [
      { kind: "setProperty" as const, path: "sender.ini", section: "hiddenAction_send", key: "sendMessageTo", value: "self", occurrence: 1 },
      { kind: "setProperty" as const, path: "receiver.ini", section: "hiddenAction_receive", key: "autoTriggerOnEvent", value: "newMessage(withTag='test')", occurrence: 1 },
    ];
    const plan = createChangePlan(index, { intent: "跨文件事件改造", operations });
    expect(plan.metadata["projectEvidence"]).toEqual([
      expect.objectContaining({ path: "receiver.ini", inheritanceOrder: ["receiver.ini"] }),
      expect.objectContaining({ path: "sender.ini", inheritanceOrder: ["sender.ini"] }),
    ]);
  });

  it("变更 all-units 模板时记录直接消费者和遮蔽范围", async () => {
    const root = await temporaryDirectory("rwmod-template-impact-");
    const config = { ...createDefaultProjectConfig("template-impact-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "all-units.template"), "[core]\nmass:1\n", "utf8");
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(join(root, "nested", "all-units.template"), "[core]\nmass:2\n", "utf8");
    const unit = "[core]\nname:Unit\nmaxHp:100\nprice:0\nradius:5\n[graphics]\nimage:SHARED:blank.png\n[movement]\nmovementType:NONE\n[attack]\ncanAttack:false\n";
    await writeFile(join(root, "root.ini"), unit, "utf8");
    await writeFile(join(root, "nested", "child.ini"), unit.replace("name:Unit", "name:Child"), "utf8");

    const index = await scanProject(root);
    expect(() => createChangePlan(index, {
      intent: "修改根模板",
      operations: [{ kind: "setProperty", path: "all-units.template", section: "core", key: "mass", value: "3", occurrence: 1 }],
    })).toThrow("globalTemplate");
    const plan = createChangePlan(index, {
      intent: "明确修改目录全局模板",
      operations: [{ kind: "setProperty", path: "all-units.template", section: "core", key: "mass", value: "3", occurrence: 1 }],
      metadata: { explicitActions: ["globalTemplate"] },
    });
    expect(plan.metadata["templateImpact"]).toEqual([{
      path: "all-units.template",
      directConsumers: 1,
      shadowedConsumers: 1,
      shadowingTemplates: ["nested/all-units.template"],
    }]);

    expect(() => createChangePlan(index, {
      intent: "给单个单位应用模板",
      operations: [{ kind: "writeTemplate", path: "other/all-units.template", content: "[core]\nmass:3\n" }],
    })).toThrow("[core] copyFrom");

    const explicit = createChangePlan(index, {
      intent: "为 other 目录创建明确要求的全局模板",
      operations: [{ kind: "writeTemplate", path: "other/all-units.template", content: "[core]\nmass:3\n" }],
      metadata: { explicitActions: ["globalTemplate"] },
    });
    expect(explicit.metadata["templateImpact"]).toEqual([{
      path: "other/all-units.template",
      directConsumers: 0,
      shadowedConsumers: 0,
      shadowingTemplates: [],
    }]);
  });

  it("写入或覆盖任意模板时规范化文本，并在诊断回归时回滚", async () => {
    const root = await temporaryDirectory("rwmod-template-write-");
    const config = { ...createDefaultProjectConfig("template-write-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "base.template"), "[core]\r\nname:Old\r\n", "utf8");

    const before = await scanProject(root);
    const plan = createChangePlan(before, {
      intent: "写入通用模板",
      operations: [
        { kind: "writeTemplate", path: "base.template", content: "\uFEFF[core]\r\nname:New\r\n" },
        { kind: "writeTemplate", path: "parts/new.template", content: "[core]\r\nmaxHp:100" },
      ],
    });
    expect((await applyChangePlan(root, plan)).applied).toBe(true);
    expect(await readFile(join(root, "base.template"), "utf8")).toBe("[core]\nname:New\n");
    expect(await readFile(join(root, "parts", "new.template"), "utf8")).toBe("[core]\nmaxHp:100\n");

    const beforeRollback = await scanProject(root);
    const invalid = createChangePlan(beforeRollback, {
      intent: "验证模板回滚",
      operations: [{ kind: "writeTemplate", path: "base.template", content: "[core]\nname:Broken\nbrokenLine\n" }],
    });
    const result = await applyChangePlan(root, invalid);
    expect(result.applied).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.regressions.some((item) => item.code === "RWPARSE003")).toBe(true);
    expect(await readFile(join(root, "base.template"), "utf8")).toBe("[core]\nname:New\n");
  });

  it("受控删除非法行、追加打包排除、提取节并插入注释", async () => {
    const root = await temporaryDirectory("rwmod-source-refactor-");
    const config = { ...createDefaultProjectConfig("source-refactor-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(
      join(root, "unit.ini"),
      [
        "[core]",
        "name:RefactorUnit",
        "mass:10",
        "maxHp:100",
        "radius:10",
        "brokenLine",
        "[graphics]",
        "image:SHARED:blank.png",
        "[movement]",
        "movementType:NONE",
        "[attack]",
        "canAttack:false",
        "[projectile_skill]",
        "directDamage:10",
        "life:60",
        "[action_upgrade]",
        "text:Upgrade",
        "buildSpeed:1s",
        "",
      ].join("\n"),
      "utf8",
    );

    const before = await scanProject(root);
    const invalid = createChangePlan(before, {
      intent: "拒绝不匹配的非法行删除",
      operations: [{ kind: "removeInvalidLine", path: "unit.ini", line: 6, expectedText: "otherLine" }],
    });
    await expect(applyChangePlan(root, invalid)).rejects.toThrow("expectedText 不一致");

    const plan = createChangePlan(before, {
      intent: "重构单位源码",
      operations: [
        { kind: "removeInvalidLine", path: "unit.ini", line: 6, expectedText: "brokenLine" },
        { kind: "addPackingExclude", pattern: "generated/**" },
        {
          kind: "extractSections",
          path: "unit.ini",
          targetPath: "parts/skills.template",
          sections: ["projectile_skill", "action_upgrade"],
          headerComment: "技能与升级节",
        },
        {
          kind: "insertComment",
          path: "unit.ini",
          beforeText: "mass:10",
          comment: "基础碰撞质量",
          occurrence: 1,
        },
      ],
    });
    const result = await applyChangePlan(root, plan);
    expect(result.applied).toBe(true);
    expect(result.changedPaths).toEqual(["parts/skills.template", "rwmod.config.json", "unit.ini"]);

    const source = await readFile(join(root, "unit.ini"), "utf8");
    expect(source).toContain("# 基础碰撞质量\nmass:10");
    expect(source).toContain("copyFrom:parts/skills.template");
    expect(source).not.toContain("brokenLine");
    expect(source).not.toContain("[projectile_skill]");
    expect(source).not.toContain("[action_upgrade]");

    const extracted = await readFile(join(root, "parts", "skills.template"), "utf8");
    expect(extracted).toContain("# 技能与升级节\n[projectile_skill]");
    expect(extracted).toContain("[action_upgrade]\ntext:Upgrade");

    const after = await scanProject(root);
    expect(after.config.packing.exclude).toContain("generated/**");
    expect(after.diagnostics.filter((diagnostic) => diagnostic.code.startsWith("RWPARSE"))).toEqual([]);
  });

  it("历史恢复拒绝受保护路径", async () => {
    const project = await createSyntheticProject();
    await expect(restoreHistoryEntries(project.root, {
      schemaVersion: "1.0.0",
      transactionId: "tampered",
      projectId: "core-test",
      kind: "change",
      createdAt: "2026-08-01T00:00:00.000Z",
      projectHash: "0".repeat(64),
      intent: "篡改历史",
      entries: [{ path: ".git/config", existed: false }],
    })).rejects.toThrow("受保护路径");
  });

  it("底层历史恢复拒绝伪造的事务与备份路径", async () => {
    const root = await temporaryDirectory("rwmod-history-boundary-");
    const manifest = {
      schemaVersion: "1.0.0" as const,
      transactionId: "tampered",
      projectId: "core-test",
      kind: "change" as const,
      createdAt: "2026-08-01T00:00:00.000Z",
      projectHash: "0".repeat(64),
      intent: "伪造历史",
      entries: [{
        path: "unit.ini",
        existed: true,
        contentHash: "0".repeat(64),
        backupPath: "files/../../outside.ini",
      }],
    };
    await mkdir(join(root, ".rwmod", "history", manifest.transactionId), { recursive: true });

    await expect(restoreHistoryEntries(root, {
      ...manifest,
      transactionId: "../tampered",
    })).rejects.toThrow("历史事务 ID 无效");
    await expect(restoreHistoryEntries(root, manifest)).rejects.toThrow("路径越过模组根目录");
  });

  it("底层历史恢复拒绝不属于模组根的项目配置", async () => {
    const root = await temporaryDirectory("rwmod-history-config-root-");
    const unrelated = await temporaryDirectory("rwmod-history-config-other-");
    await mkdir(join(root, ".rwmod", "history", "tampered"), { recursive: true });
    await writeFile(
      join(unrelated, "rwmod.config.json"),
      `${JSON.stringify(createDefaultProjectConfig("unrelated-history-config"), null, 2)}\n`,
      "utf8",
    );

    await expect(restoreHistoryEntries(root, {
      schemaVersion: "1.0.0",
      transactionId: "tampered",
      projectId: "core-test",
      kind: "change",
      createdAt: "2026-08-01T00:00:00.000Z",
      projectHash: "0".repeat(64),
      intent: "越界配置",
      entries: [{ path: "rwmod.config.json", existed: false }],
    }, {
      allowProjectConfig: true,
      projectConfigPath: join(unrelated, "rwmod.config.json"),
    })).rejects.toThrow("项目配置不属于当前模组根目录");
  });

  it("版本迁移要求显式授权、应用规则并保留前序配置修改", async () => {
    const root = await temporaryDirectory("rwmod-migrate-");
    const config = { ...createDefaultProjectConfig("migrate-test"), permissions: { write: true } };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await writeFile(join(root, "unit.ini"), "[core]\nname:Migrate\noldKey:value\n", "utf8");
    const before = await scanProject(root);
    const operation = {
      kind: "migrateVersion" as const,
      fromVersion: "1.15",
      toVersion: "1.14",
      toChannel: "legacy" as const,
      rules: ["rename-key:[core].oldKey=newKey"],
    };
    const denied = createChangePlan(before, { intent: "未授权迁移", operations: [operation] });
    await expect(applyChangePlan(root, denied)).rejects.toThrow("explicitActions 显式包含 versionMigration");

    const allowed = createChangePlan(before, {
      intent: "迁移到旧版",
      operations: [{ kind: "addPackingExclude", pattern: "generated-before-migration/**" }, operation],
      metadata: { explicitActions: ["versionMigration"] },
    });
    expect((await applyChangePlan(root, allowed)).applied).toBe(true);
    expect(await readFile(join(root, "unit.ini"), "utf8")).toContain("newKey:value");
    const after = await scanProject(root);
    expect(after.config.target.primary).toEqual({ version: "1.14", channel: "legacy" });
    expect(after.config.target.compatibility).toContainEqual({ version: "1.15", channel: "stable" });
    expect(after.config.packing.exclude).toContain("generated-before-migration/**");
  });

  it("移动素材时更新相对引用且不索引旧路径", async () => {
    const project = await createSyntheticProject();
    await enableWrite(project.root);
    const before = await scanProject(project.root);
    const plan = createChangePlan(before, {
      intent: "整理素材目录",
      operations: [
        { kind: "moveAsset", from: "Tank.PNG", to: "art/tank.png", updateReferences: true },
      ],
    });
    const result = await applyChangePlan(project.root, plan);
    expect(result.applied).toBe(true);
    expect(existsSync(join(project.root, "Tank.PNG"))).toBe(false);
    expect(existsSync(join(project.root, "art", "tank.png"))).toBe(true);
    expect(await readFile(join(project.root, "base.template"), "utf8")).toContain("image:art/tank.png");
    expect(await readFile(join(project.root, "unit.ini"), "utf8")).toContain("image:/art/tank.png");
  });

  it("通过计划产物新建素材并纳入历史回滚", async () => {
    const project = await createSyntheticProject();
    await enableWrite(project.root);
    const planId = "replace-asset-create";
    const artifact = Uint8Array.of(9, 8, 7, 6);
    const artifactPath = join(project.root, ".rwmod", "plans", planId, "assets", "new.rwanim.json");
    await mkdir(join(project.root, ".rwmod", "plans", planId, "assets"), { recursive: true });
    await writeFile(artifactPath, artifact);
    const before = await scanProject(project.root);
    const plan = createChangePlan(before, {
      planId,
      intent: "生成新贴图",
      operations: [{
        kind: "replaceAsset",
        target: "generated/new.rwanim.json",
        artifact: `.rwmod/plans/${planId}/assets/new.rwanim.json`,
        expectedHash: null,
        artifactHash: sha256(artifact),
        bytes: artifact.byteLength,
        mime: "application/json",
        overwrite: false,
        recipe: { operation: "extract" },
      }],
    });
    const result = await applyChangePlan(project.root, plan);
    expect(result.applied).toBe(true);
    expect(await readFile(join(project.root, "generated", "new.rwanim.json"))).toEqual(Buffer.from(artifact));
    expect((await listHistory(project.root)).find((item) => item.transactionId === result.transactionId)?.entries)
      .toEqual(expect.arrayContaining([expect.objectContaining({ path: "generated/new.rwanim.json", existed: false })]));
    await restoreHistoryTransaction(project.root, result.transactionId);
    expect(existsSync(join(project.root, "generated", "new.rwanim.json"))).toBe(false);
  });

  it("覆盖素材要求 binaryOverwrite、原始哈希和产物大小哈希一致", async () => {
    const project = await createSyntheticProject();
    await enableWrite(project.root);
    const planId = "replace-asset-overwrite";
    const artifact = Uint8Array.of(4, 3, 2, 1, 0);
    await mkdir(join(project.root, ".rwmod", "plans", planId, "assets"), { recursive: true });
    await writeFile(join(project.root, ".rwmod", "plans", planId, "assets", "replacement.png"), artifact);
    const old = await readFile(join(project.root, "Tank.PNG"));
    const before = await scanProject(project.root);
    const operation = {
      kind: "replaceAsset" as const,
      target: "Tank.PNG",
      artifact: `.rwmod/plans/${planId}/assets/replacement.png`,
      expectedHash: sha256(old),
      artifactHash: sha256(artifact),
      bytes: artifact.byteLength,
      mime: "image/png",
      overwrite: true,
    };
    const denied = createChangePlan(before, { planId, intent: "未经授权覆盖", operations: [operation] });
    await expect(applyChangePlan(project.root, denied)).rejects.toThrow("binaryOverwrite");
    const plan = createChangePlan(before, {
      planId,
      intent: "覆盖旧贴图",
      operations: [operation],
      metadata: { explicitActions: ["binaryOverwrite"] },
    });
    const result = await applyChangePlan(project.root, plan);
    expect(result.applied).toBe(true);
    expect(await readFile(join(project.root, "Tank.PNG"))).toEqual(Buffer.from(artifact));
    await restoreHistoryTransaction(project.root, result.transactionId);
    expect(await readFile(join(project.root, "Tank.PNG"))).toEqual(old);

    const wrongSize = createChangePlan(await scanProject(project.root), {
      planId,
      intent: "拒绝错误产物大小",
      operations: [{ ...operation, artifact: `.rwmod/plans/${planId}/assets/replacement.png`, bytes: artifact.byteLength + 1 }],
      metadata: { explicitActions: ["binaryOverwrite"] },
    });
    await expect(applyChangePlan(project.root, wrongSize)).rejects.toThrow("产物大小不匹配");
  });
});

const lukeRootInput = process.env["RWMOD_LUKE_ROOT"];
const lukeRoot = lukeRootInput === undefined ? undefined : resolve(lukeRootInput);
const hasExplicitLukeRoot = lukeRoot !== undefined && existsSync(lukeRoot);

describe.skipIf(!hasExplicitLukeRoot)("显式 Luke 工程扫描验收", () => {
  it("只扫描临时副本中的 15 个 ini，且从不索引 bak", async () => {
    if (lukeRoot === undefined) throw new Error("测试要求显式设置 RWMOD_LUKE_ROOT");
    const root = await temporaryDirectory("rwmod-luke-");
    const modRoot = join(root, "mod");
    await cp(lukeRoot, modRoot, { recursive: true, preserveTimestamps: true });
    const config = { ...createDefaultProjectConfig("luke-fixture"), modRoot: "mod" };
    await writeFile(join(root, "rwmod.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    expect(index.configFiles).toHaveLength(15);
    expect(index.configFiles.every((file) => !file.path.toLocaleLowerCase("en").endsWith(".bak"))).toBe(true);
    expect(index.diagnostics.filter((diagnostic) => diagnostic.code.startsWith("RWPARSE"))).toEqual([]);

    const firstSource = await readFile(index.configFiles[0]?.absolutePath ?? "");
    expect(firstSource.length).toBeGreaterThan(0);
  });
});

describe("组件组合示例", () => {
  it("按 copyFrom 源码顺序解析多父模板的覆盖关系", async () => {
    const root = fileURLToPath(new URL("../../../examples/component-composition", import.meta.url));
    const index = await scanProject(root, { includeOrphanAssetDiagnostics: false });
    const parents = (path: string): readonly string[] =>
      index.references
        .filter((reference) => reference.kind === "fileInherits" && reference.path === path)
        .map((reference) => reference.target);

    expect(parents("units/assault.ini")).toEqual([
      "components/chassis.template",
      "components/weapon.template",
      "components/overdrive.template",
    ]);
    expect(parents("units/scout.ini")).toEqual([
      "components/weapon.template",
      "components/chassis.template",
    ]);

    const assault = resolveEffective(index, "units/assault.ini", "core");
    expect(assault.inheritanceOrder).toEqual([
      "components/chassis.template",
      "components/weapon.template",
      "components/overdrive.template",
      "units/assault.ini",
    ]);
    expect(assault.properties.find((property) => property.key === "maxHp")).toMatchObject({
      value: "180",
      sourcePath: "components/weapon.template",
      overridden: [{ sourcePath: "components/chassis.template", value: "100" }],
    });

    const scout = resolveEffective(index, "units/scout.ini", "core");
    expect(scout.inheritanceOrder).toEqual([
      "components/weapon.template",
      "components/chassis.template",
      "units/scout.ini",
    ]);
    expect(scout.properties.find((property) => property.key === "maxHp")).toMatchObject({
      value: "100",
      sourcePath: "components/chassis.template",
      overridden: [{ sourcePath: "components/weapon.template", value: "180" }],
    });

    expect(
      index.references
        .filter((reference) => reference.kind === "fileInherits" || reference.target === "overdriveEnabled")
        .every((reference) => reference.resolvedSymbolIds.length === 1),
    ).toBe(true);
    expect(index.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  });
});
