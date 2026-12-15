import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { RwmodExampleCatalogSchema } from "../packages/schema/dist/index.js";
import { detectTutorialRiskDiagnostics, loadSimulatorScenarioFile, scanProject } from "../packages/core/dist/index.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = async path => JSON.parse(await readFile(resolve(root, path), "utf8"));
const { projects, lessons } = RwmodExampleCatalogSchema.parse(await json("examples/catalog.json"));
const recipes = new Set((await json("knowledge/extensions/rwmod-pattern-library/catalog.json")).recipes.map(r => r.id));
assert.equal(lessons.length, 50);
assert.equal(new Set(lessons.map(l => l.projectId)).size, 7);
const paths = new Set(lessons.map(l => l.samplePath));
assert.equal(paths.size, lessons.length);
assert.equal(lessons.filter(l => l.samplePath.endsWith(".ini")).length, 36);
const digitsPath = "examples/tutorial-templates-resources/samples/digits.png";
const digits = await readFile(resolve(root, digitsPath));
assert.deepEqual([digits.readUInt32BE(16), digits.readUInt32BE(20)], [70, 13]);
const warnings = new Set();
for (const lesson of lessons) {
  const content = await readFile(resolve(root, lesson.samplePath), "utf8");
  assert(content.trim(), "空样例 " + lesson.id);
  assert(!/(?:\b[a-z]:[\\/]|(?:^|\s)\\\\|https?:\/\/|^\s*#\s*(?:作者|来源|出处|原文件|.*样本)\s*[:：])/imu.test(content), "样例含来源标记或外部路径 " + lesson.id);
  const codes = new Set(detectTutorialRiskDiagnostics(lesson.projectId, lesson.samplePath, content).map(d => d.code));
  assert.deepEqual([...codes].sort(), [...lesson.riskCodes].sort(), "样例风险变化 " + lesson.id);
  for (const code of codes) warnings.add(lesson.id + ":" + code);
  for (const id of lesson.relatedRecipes) assert(recipes.has(id), "缺少配方 " + id);
}
let scenarios = 0;
for (const p of projects) {
  assert.equal(p.path, "examples/" + p.id);
  assert.equal(p.configPath, p.path + "/rwmod.config.json");
  const directory = resolve(root, p.path);
  if (p.kind === "host") {
    for (const name of await readdir(resolve(directory, "samples")))
      assert(paths.has(p.path + "/samples/" + name) || p.path + "/samples/" + name === digitsPath, "未登记的样例 " + name);
  }
  const names = await readdir(directory);
  assert(names.every(n => ["README.md", "mod", "samples", "rwmod.config.json", "tests", ".rwmod", ".codegraph"].includes(n)),
    "项目中有未登记的目录或文件 " + p.id);
  const config = await json(p.configPath);
  assert.equal(config.projectId, p.id);
  assert.equal(config.target.primary.version, p.version);
  const index = await scanProject(directory);
  const errors = index.diagnostics.filter(d => d.severity === "error" || (p.kind === "host" && d.severity === "warning"));
  assert.deepEqual(errors.map(d => d.code), [], p.id);
  const units = new Set(index.symbols.filter(s => s.kind === "unit").map(s => s.name));
  for (const name of p.entryUnits) assert(units.has(name), "缺少单位 " + name);
  for (const path of p.scenarios) {
    const base = p.path + "/" + config.modRoot + "/";
    assert(path.startsWith(base + "tests/simulator/") && path.endsWith(".rwsim.json"));
    await loadSimulatorScenarioFile(index.root, path.slice(base.length));
    scenarios++;
  }
}
console.log(JSON.stringify({ ok: true, projects: projects.length, lessons: lessons.length, scenarios, warnings: warnings.size }));
