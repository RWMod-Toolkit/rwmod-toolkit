import { posix } from "node:path";
import { recipePath, type readRecipe } from "@rwmod/kb";
import { parseRwmod, renderDocument, type TextEdit } from "@rwmod/parser";
import type { SimulatorScenarioStep } from "@rwmod/schema";
import { normalizeRelativePath, pathKey } from "./paths.js";
import { isProseKey, isUnitReference, splitTopLevelAssignments, unitReferenceToken } from "./value-list.js";

// 仅处理接受单位类型名的参数，避免把 sendMessageTo 等单位实例表达式当成类型。
const actionUnits = new Set([
  "addunitsintotransport", "addwaypoint_unittype", "guibuildunit", "ai_considersameasbuilding",
  "unitshowninui", "textaddunitname", "descriptionaddfromunit", "descriptionaddunitstats",
]);

function refersToUnit(key: string, section: string) {
  return !isProseKey(key) && (isUnitReference(key, section) ||
    section === "core" && key === "overrideandreplace" || section === "ai" && key === "upgradedfrom" ||
    /^(?:action|hiddenaction|template)_/u.test(section) && actionUnits.has(key));
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " 必须为 JSON 对象");
  return value as Record<string, unknown>;
}

export function unitKey(name: string) {
  return name.normalize("NFC").toLowerCase();
}

export function parseRecipeMapping(input: unknown = {}) {
  const data = record(input, "配方映射");
  if (Object.keys(data).some(key => key !== "units" && key !== "paths")) throw new Error("配方映射只允许 units 和 paths");
  function pairs(kind: "units" | "paths") {
    const values = data[kind] === undefined ? {} : record(data[kind], kind);
    const seen = new Set<string>();
    return Object.fromEntries(Object.entries(values).map(([from, to]) => {
      if (typeof to !== "string" || !from || !to) throw new Error(kind + " 映射必须为非空字符串");
      if (kind === "paths") {
        if (posix.extname(recipePath.parse(from)).toLowerCase() !== posix.extname(recipePath.parse(to)).toLowerCase())
          throw new Error("配方路径映射不能改变文件类型：" + from);
      } else if (to.length > 512 || !/^[\p{L}\p{N}_.-]+$/u.test(to) || /^(?:self(?:\.|$)|none$|ignore$)/iu.test(to)) {
        throw new Error("无效的配方单位名：" + to);
      }
      const key = kind === "paths" ? pathKey(from) : unitKey(from);
      if (seen.has(key)) throw new Error("配方映射来源重复：" + from);
      seen.add(key);
      return [from, to] as const;
    }));
  }
  return { units: pairs("units"), paths: pairs("paths") };
}

/** 只改配方内部的名称和路径引用，保留注释、标签、行动名与场景别名。 */
export function mapRecipe(recipe: ReturnType<typeof readRecipe>, input?: unknown) {
  const mapping = parseRecipeMapping(input);
  const units = new Map(Object.entries(mapping.units).map(([name, to]) => [unitKey(name), to]));
  const paths = new Map(Object.entries(mapping.paths).map(([path, to]) => [pathKey(path), to]));
  if (!units.size && !paths.size) return { ...recipe, mapping };
  const unit = (name: string) => units.get(unitKey(name)) ?? name;
  const mappedPath = (path: string) => paths.get(pathKey(path)) ?? path;
  const names = new Set<string>();
  const result = structuredClone(recipe);
  for (const file of result.files) {
    const source = file.path;
    file.path = mappedPath(source);
    const document = parseRwmod(Buffer.from(file.content));
    const edits: TextEdit[] = [];
    for (const node of document.nodes) {
      if (node.kind !== "property" || !node.section || /^comment_/iu.test(node.section) || node.key.startsWith("@")) continue;
      const section = node.section.toLowerCase();
      const key = node.key.toLowerCase();
      let value = node.value;
      if (section === "core" && key === "name") {
        names.add(unitKey(value));
        value = unit(value);
      } else if (paths.size && section === "core" && key === "copyfrom") {
        value = value.split(",").map(item => {
          const token = item.trim();
          if (!token || /^(?:(?:CORE|SHARED):|NONE$|IGNORE$)/iu.test(token)) return item;
          if (token.includes("${")) throw new Error("无法安全映射动态继承路径：" + token);
          const root = /^(?:ROOT:[/\\]*|[/\\]+)/iu.exec(token)?.[0] ?? "";
          const target = normalizeRelativePath(posix.join(root ? "" : posix.dirname(source), token.slice(root.length).replaceAll("\\", "/")));
          const next = mappedPath(target);
          if (next === target && (root || posix.dirname(source) === posix.dirname(file.path))) return item;
          return item.replace(token, root ? root + next : posix.relative(posix.dirname(file.path), next));
        }).join(",");
      } else if (units.size && refersToUnit(key, section)) {
        value = splitTopLevelAssignments(value, ",", true).map(item => {
          const { target, prefix, offset } = unitReferenceToken(item);
          if (/^(?:unitref\s|(?:CORE|SHARED):)/iu.test(prefix)) return item;
          if (target.includes("${")) throw new Error("无法安全映射动态单位引用：" + target);
          return item.slice(0, offset) + unit(target) + item.slice(offset + target.length);
        }).join(",");
      }
      if (value !== node.value) edits.push({ range: node.rawValueRange, newText: node.rawValue.replace(node.value, () => value) });
    }
    if (edits.length) file.content = Buffer.from(renderDocument(document, edits)).toString("utf8");
  }
  for (const name of Object.keys(mapping.units)) {
    if (!names.has(unitKey(name))) throw new Error("配方中没有该单位：" + name);
  }
  const files = new Set(recipe.files.map(file => pathKey(file.path)));
  for (const path of Object.keys(mapping.paths)) {
    if (!files.has(pathKey(path))) throw new Error("配方中没有该路径：" + path);
  }

  function updateSteps(steps: readonly SimulatorScenarioStep[]) {
    for (const step of steps) {
      if (step.type === "spawn") step.unitType = unit(step.unitType);
      if (step.type === "bindUnit" && step.selector.unitType) step.selector.unitType = unit(step.selector.unitType);
      if ("steps" in step) updateSteps(step.steps);
      if (step.type === "if") {
        updateSteps(step.then);
        if (step.else) updateSteps(step.else);
      }
    }
  }
  result.entryUnits = result.entryUnits.map(unit);
  if (result.scenario) {
    updateSteps(result.scenario.steps);
    const coverage = result.scenario.coverage;
    if (coverage?.units) coverage.units = coverage.units.map(unit);
    if (coverage?.paths) coverage.paths = coverage.paths.map(mappedPath);
  }
  return { ...result, mapping };
}
