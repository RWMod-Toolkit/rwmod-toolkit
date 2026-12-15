import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRwmod, removePropertyEdit, removeSectionEdits, renderDocument, setPropertyEdit } from "./index.js";

describe("无损 RWMod CST", () => {
  it("保留 UTF-8 BOM、中文、注释、等号和混合换行", () => {
    const source = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("# 注释\r\n[core]\nname = 单位甲\rmaxHp: 100\r\n", "utf8"),
    ]);
    const document = parseRwmod(source);
    expect(document.hasBom).toBe(true);
    expect(document.issues).toEqual([]);
    expect(Buffer.from(renderDocument(document))).toEqual(source);
  });

  it("只替换属性值字节，保留分隔符和空白", () => {
    const source = Buffer.from("[core]\r\nname =  单位甲  \r\n", "utf8");
    const document = parseRwmod(source);
    const output = renderDocument(document, [
      setPropertyEdit(document, { section: "core", key: "name" }, "单位乙"),
    ]);
    expect(Buffer.from(output).toString("utf8")).toBe("[core]\r\nname =  单位乙  \r\n");
  });

  it("按节序号与键序号编辑重复项并拒绝裸换行", () => {
    const source = "[core]\r\nname:A\r\n[core]\r\nname:B\r\nname:C\r\n";
    const document = parseRwmod(Buffer.from(source));
    const selector = { section: "core", sectionOccurrence: 2, key: "name", occurrence: 2 };
    expect(Buffer.from(renderDocument(document, [setPropertyEdit(document, selector, "D")])).toString("utf8"))
      .toBe(source.replace("name:C", "name:D"));
    expect(() => setPropertyEdit(document, selector, "裸\n换行")).toThrow("三引号");
  });

  it("删除最后一个属性仍保留节标题", () => {
    const source = Buffer.from("[core]\nname:Unit\n[hiddenAction_old]\nautoTrigger:true\n[graphics]\nimage:SHARED:blank.png\n", "utf8");
    const document = parseRwmod(source);
    const output = renderDocument(document, [
      removePropertyEdit(document, { section: "hiddenAction_old", key: "autoTrigger" }),
    ]);
    expect(Buffer.from(output).toString("utf8")).toBe("[core]\nname:Unit\n[hiddenAction_old]\n[graphics]\nimage:SHARED:blank.png\n");
  });

  it("节内仍有注释时只删除属性", () => {
    const source = Buffer.from("[hiddenAction_old]\n# 保留原因\nautoTrigger:true\n", "utf8");
    const document = parseRwmod(source);
    const output = renderDocument(document, [
      removePropertyEdit(document, { section: "hiddenAction_old", key: "autoTrigger" }),
    ]);
    expect(Buffer.from(output).toString("utf8")).toBe("[hiddenAction_old]\n# 保留原因\n");
  });

  it("整节删除按序号选择重复节并明确保留或删除注释", () => {
    const source = "\uFEFF[effect_a]\r\na:1\r\n[effect_a]\r\n# 第二节\r\nb:2";
    const document = parseRwmod(Buffer.from(source));
    expect(() => removeSectionEdits(document, "effect_a", undefined, "keep")).toThrow("指定节序号");
    for (const comments of ["keep", "remove"] as const) {
      const output = renderDocument(document, removeSectionEdits(document, "effect_a", 2, comments));
      expect(Buffer.from(output).toString("utf8")).toBe("\uFEFF[effect_a]\r\na:1\r\n" + (comments === "keep" ? "# 第二节\r\n" : ""));
    }
  });

  it("拒绝重叠编辑", async () => {
    const { applyTextEdits } = await import("./index.js");
    expect(() =>
      applyTextEdits(Buffer.from("abcdef"), [
        { range: { startByte: 1, endByte: 4 }, newText: "x" },
        { range: { startByte: 3, endByte: 5 }, newText: "y" },
      ]),
    ).toThrow("彼此重叠");
  });

  it("忽略三引号禁用块并合并多行属性", () => {
    const source = Buffer.from(
      [
        "[core]",
        'spawnUnits:"""alpha,',
        'beta"""',
        '"""[hiddenAction_disabled]',
        "alsoTriggerAction:missing",
        'deleteSelf:true"""',
        "[comment_notes]",
        "这里的裸文本不参与语法分析",
        "[action_live]",
        "text:可用行动",
        "",
      ].join("\n"),
      "utf8",
    );

    const document = parseRwmod(source);
    expect(document.issues).toEqual([]);
    expect(
      document.nodes.find(
        (node) => node.kind === "property" && node.key === "spawnUnits",
      ),
    ).toMatchObject({ value: "alpha,\nbeta" });
    expect(
      document.nodes.some(
        (node) => node.kind === "section" && node.name === "hiddenAction_disabled",
      ),
    ).toBe(false);
    expect(
      document.nodes.some(
        (node) => node.kind === "property" && node.key === "alsoTriggerAction",
      ),
    ).toBe(false);
    expect(
      document.nodes.some(
        (node) => node.kind === "section" && node.name === "action_live",
      ),
    ).toBe(true);
    expect(Buffer.from(renderDocument(document))).toEqual(source);
  });
});

const lukeRootInput = process.env["RWMOD_LUKE_ROOT"];
const lukeRoot = lukeRootInput === undefined ? undefined : resolve(lukeRootInput);
const hasExplicitLukeRoot = lukeRoot !== undefined && existsSync(lukeRoot);

describe.skipIf(!hasExplicitLukeRoot)("显式 Luke 15 文件验收", () => {
  it("零解析错误且无操作往返字节完全一致", async () => {
    if (lukeRoot === undefined) throw new Error("测试要求显式设置 RWMOD_LUKE_ROOT");
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(lukeRoot, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.toLocaleLowerCase("en").endsWith(".ini"))
      .map((entry) => resolve(entry.parentPath, entry.name))
      .sort((left, right) => left.localeCompare(right, "zh-CN"));

    expect(files).toHaveLength(15);
    for (const path of files) {
      const source = readFileSync(path);
      const document = parseRwmod(source);
      expect(document.issues, path).toEqual([]);
      expect(Buffer.from(renderDocument(document)), path).toEqual(source);
    }
  });
});
