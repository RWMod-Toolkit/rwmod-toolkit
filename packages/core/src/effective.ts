import { extname } from "node:path";
import type { ByteSpan, PropertyNode } from "@rwmod/parser";
import type { Diagnostic, JsonValue } from "@rwmod/schema";
import { createDiagnostic } from "./diagnostics.js";
import { pathKey } from "./paths.js";
import type { EffectiveProperty, EffectiveResult, IndexedConfigFile, ProjectIndex } from "./types.js";

type EffectiveIndex = Pick<ProjectIndex, "config" | "configFiles" | "references">;

interface EffectiveLookups {
  readonly files: ReadonlyMap<string, IndexedConfigFile>;
  readonly parents: ReadonlyMap<string, readonly string[]>;
  readonly directoryTemplates: ReadonlyMap<string, string>;
}

const lookupCache = new WeakMap<EffectiveIndex, EffectiveLookups>();

function effectiveLookups(index: EffectiveIndex): EffectiveLookups {
  const cached = lookupCache.get(index);
  if (cached !== undefined) return cached;

  const files = new Map(index.configFiles.map((file) => [pathKey(file.path), file]));
  const parents = new Map<string, string[]>();
  const directoryTemplates = new Map<string, string>();
  const latestCopyFrom = new Map<string, number>();
  for (const reference of index.references) {
    if (reference.kind !== "fileInherits" || reference.external || reference.resolvedSymbolIds.length === 0) continue;
    const key = pathKey(reference.path);
    if (reference.propertyKey === "@all-units.template") {
      directoryTemplates.set(key, reference.target);
    } else if (reference.propertyKey === "copyFrom") {
      const previous = latestCopyFrom.get(key) ?? -1;
      const position = reference.valueRange?.startByte ?? reference.range?.startByte ?? 0;
      if (position < previous) continue;
      const targets = position === previous ? parents.get(key) ?? [] : [];
      targets.push(reference.target);
      parents.set(key, targets);
      latestCopyFrom.set(key, position);
    }
  }
  const lookups = { files, parents, directoryTemplates };
  lookupCache.set(index, lookups);
  return lookups;
}

function fileParents(index: EffectiveIndex, file: IndexedConfigFile): readonly string[] {
  return effectiveLookups(index).parents.get(pathKey(file.path)) ?? [];
}

export function inheritancePath(index: EffectiveIndex, consumer: string, source: string): string[] {
  const { parents, directoryTemplates } = effectiveLookups(index);
  const seen = new Set<string>();
  const queue = [[consumer]];
  for (const chain of queue) {
    const last = pathKey(chain.at(-1)!);
    if (last === pathKey(source)) return chain;
    if (seen.has(last)) continue;
    seen.add(last);
    for (const parent of parents.get(last) ?? []) queue.push([...chain, parent]);
    const template = chain.length === 1 ? directoryTemplates.get(last) : undefined;
    if (template) queue.push([...chain, template]);
  }
  return [consumer];
}

function findFile(index: EffectiveIndex, path: string): IndexedConfigFile | undefined {
  return effectiveLookups(index).files.get(pathKey(path));
}

export function isLoadableEntry(file: IndexedConfigFile): boolean {
  if (extname(file.path).toLowerCase() !== ".ini") return false;
  const flag = file.document.nodes.findLast((node): node is PropertyNode =>
    node.kind === "property" && node.section === "core" &&
    node.key === "dont_load");
  return !["true", "1"].includes(flag?.value.toLowerCase() ?? "");
}

const effectiveCache = new WeakMap<EffectiveIndex, Map<string, EffectiveResult>>();
const autoTriggerIntervals: Readonly<Record<string, number>> = { everyframe: 1, every4frames: 4, every8frames: 8 };

export function autoTriggerIntervalTicks(rate: string): number | null {
  const key = rate.toLowerCase();
  return Object.hasOwn(autoTriggerIntervals, key) ? autoTriggerIntervals[key] ?? null : null;
}

export function resolveEffective(index: EffectiveIndex, path: string, sectionFilter?: string): EffectiveResult {
  let cache = effectiveCache.get(index);
  if (cache === undefined) {
    cache = new Map();
    effectiveCache.set(index, cache);
  }
  const key = pathKey(path);
  const cached = cache.get(key) ?? resolveUnfiltered(index, path);
  cache.set(key, cached);
  if (sectionFilter === undefined) return cached;
  const match = sectionFilter.toLowerCase();
  return {
    ...cached,
    sections: cached.sections.filter((section) => section.name.toLowerCase() === match),
    properties: cached.properties.filter((property) => property.section.toLowerCase() === match),
  };
}

function resolveUnfiltered(index: EffectiveIndex, path: string): EffectiveResult {
  const entry = findFile(index, path);
  if (entry === undefined) throw new Error(`项目中不存在配置文件：${path}`);
  const consumerPath = entry.path;
  const diagnostics: Diagnostic[] = [];
  const definitions = new Map<string, { name: string; path: string; range: ByteSpan }>();
  const sections = new Map<string, Map<string, EffectiveProperty>>();
  const order: string[] = [];
  const active: string[] = [];
  const visited = new Set<string>();

  function merge(file: IndexedConfigFile, depth: number): void {
    const key = pathKey(file.path);
    if (active.includes(key) || depth > 10) {
      const cycle = [...active, key];
      diagnostics.push(createDiagnostic({ projectId: index.config.projectId,
        code: depth > 10 ? "RWMOD_INHERITANCE_DEPTH" : "RWMOD_INHERITANCE_CYCLE",
        category: "reference", severity: "error", engineFatal: isLoadableEntry(entry!), message: `文件继承超过范围：${cycle.join(" -> ")}`,
        path: file.path, details: { cycle, consumerPath } }));
      return;
    }
    if (visited.has(key)) return;
    visited.add(key);
    active.push(key);
    order.unshift(file.path);
    const skipped = new Set([...sections].filter(([, properties]) =>
      ["true", "1"].includes(properties.get("@copyFrom_skipThisSection")?.value.toLowerCase() ?? ""))
      .map(([section]) => section));
    const local = new Map<string, Map<string, EffectiveProperty>>();
    for (const node of file.document.nodes) {
      if (node.kind === "section") {
        const name = node.name;
        if (!skipped.has(name)) {
          if (!definitions.has(name)) definitions.set(name, { name: node.name, path: file.path, range: node.nameRange });
          if (!local.has(name)) local.set(name, new Map());
        }
      }
      if (node.kind !== "property" || node.section === undefined) continue;
      const section = node.section;
      if (skipped.has(section)) continue;
      const properties = local.get(section) ?? new Map<string, EffectiveProperty>();
      const key = node.key;
      const prior = properties.get(key);
      properties.set(key, { section: node.section, key: node.key, value: node.value, rawValue: node.rawValue.trim(),
        sourcePath: file.path, sourceSection: node.section, sourceKey: node.key, range: node.valueRange,
        overridden: prior === undefined ? [] : [...prior.overridden, {sourcePath: prior.sourcePath, range: prior.range, value: prior.value}] });
      local.set(section, properties);
    }
    for (const [section, localProperties] of local) {
      const current = sections.get(section) ?? new Map<string, EffectiveProperty>();
      for (const [key, property] of localProperties) {
        const prior = current.get(key);
        current.set(key, prior === undefined ? property : { ...prior,
          overridden: [...property.overridden, {sourcePath: property.sourcePath, range: property.range, value: property.value}, ...prior.overridden] });
      }
      sections.set(section, current);
    }
    // 原版按倒序把父文件自身的值填入，再递归其父链。目录模板只在入口链之后处理。
    for (const parentPath of [...fileParents(index, file)].reverse()) {
      const parent = findFile(index, parentPath);
      if (parent !== undefined) merge(parent, depth + 1);
    }
    active.pop();
  }
  merge(entry, 0);
  const templatePath = effectiveLookups(index).directoryTemplates.get(pathKey(entry.path));
  if (templatePath !== undefined) {
    const template = findFile(index, templatePath);
    if (template !== undefined) merge(template, 1);
  }

  const reported = new Set<string>();
  const memo = new Map<string, ReadonlyMap<string, EffectiveProperty>>();
  const report = (
    code: string,
    message: string,
    property: EffectiveProperty,
    details: Readonly<Record<string, JsonValue>>,
    engineFatal = isLoadableEntry(entry),
    severity: "error" | "warning" = "error",
  ): void => {
    const id = `${code}\0${property.sourcePath}\0${property.range.startByte}\0${details["name"] ?? ""}`;
    if (reported.has(id)) return;
    reported.add(id);
    diagnostics.push(createDiagnostic({
      projectId: index.config.projectId,
      code,
      category: "reference",
      severity,
      message,
      path: property.sourcePath,
      range: property.range,
      engineFatal,
      details: { ...details, consumerPath: entry.path, section: property.section, key: property.key },
    }));
  };

  const resolveSection = (
    section: string,
    depth: number,
    active: readonly string[],
  ): ReadonlyMap<string, EffectiveProperty> => {
    const normalized = section;
    const local = sections.get(normalized) ?? new Map<string, EffectiveProperty>();
    const directive = local.get("@copyFromSection");
    const cycleAt = active.indexOf(normalized);
    if (cycleAt >= 0) {
      if (directive !== undefined) {
        const cycle = [...active.slice(cycleAt), normalized];
        report("RWMOD_INHERITANCE_CYCLE", `检测到节继承环：${cycle.join(" -> ")}`, directive, { cycle });
      }
      return new Map();
    }
    const cacheKey = `${normalized}\0${depth}`;
    const cached = memo.get(cacheKey);
    if (cached !== undefined) return cached;

    const resolved = new Map<string, EffectiveProperty>();
    const displaySection = directive?.section ?? local.values().next().value?.section ?? section;
    if (directive !== undefined) {
      if (depth > 10) {
        report(
          "RWMOD_INHERITANCE_DEPTH",
          `节继承超过 10 层：${displaySection}`,
          directive,
          { section: displaySection },
        );
      } else {
        for (const target of directive.value.split(",").map((value) => value.trim()).filter(Boolean).reverse()) {
          if (!(sections.get(target)?.size)) report("RWMOD_REFERENCE_UNKNOWN", `无法解析节继承：${target}`, directive, { target });
          for (const [key, property] of resolveSection(target, depth + 1, [...active, normalized])) {
            if (key === "@copyFromSection" || property.value === "IGNORE") continue;
            const prior = resolved.get(key);
            resolved.set(key, prior === undefined ? { ...property, section: displaySection } : { ...prior, overridden: [...property.overridden, { sourcePath: property.sourcePath, range: property.range, value: property.value }, ...prior.overridden] });
          }
        }
      }
    }
    for (const [key, property] of local) {
      const prior = resolved.get(key);
      resolved.set(key, prior === undefined ? property : {
        ...property,
        overridden: [
          ...prior.overridden,
          { sourcePath: prior.sourcePath, range: prior.range, value: prior.value },
          ...property.overridden,
        ],
      });
    }
    memo.set(cacheKey, resolved);
    return resolved;
  };

  const effective = [...sections.keys()].flatMap((section) => [...resolveSection(section, 0, [])].map(([, property]) => property));
  const globals = new Map<string, EffectiveProperty>();
  const locals = new Map<string, Map<string, EffectiveProperty>>();
  const values = new Map(effective.map((property) => [`${property.section}\0${property.key}`, property.value]));
  const skipMacroSection = (section: string) => /^(?:comment_|template_)/u.test(section);
  const definitionSource = (property: EffectiveProperty) => ({ path: property.sourcePath, section: property.sourceSection,
    key: property.sourceKey, range: { ...property.range } });
  for (const property of effective) {
    const definition = /^@(global|define) (.*)$/u.exec(property.key);
    if (definition === null || property.value === "IGNORE" || definition[1] === "define" && skipMacroSection(property.section)) continue;
    const name = definition[2]?.trim() ?? "";
    const valid = name.length > 0 && !/[ }$.{\-+:(]/u.test(name) && !/^\p{Nd}$/u.test(name.charAt(0));
    if (!valid || sections.get(name)?.size) {
      report("RWMOD_MACRO_INVALID_DEFINITION", `原版拒绝静态宏定义：${property.key}`, property,
        { name, reason: valid ? "sectionNameCollision" : "invalidName" });
    }
    if (property.value.includes("${")) {
      report("RWMOD_MACRO_DYNAMIC_DEFINITION", `宏定义不能引用动态值：${property.key}`, property, { name });
    }
    if (definition[1] === "global") globals.set(name, property);
    else {
      const local = locals.get(property.section) ?? new Map<string, EffectiveProperty>();
      local.set(name, property);
      locals.set(property.section, local);
    }
  }
  const expanded = effective.map((property) => {
    if (!property.value.includes("${") || skipMacroSection(property.section) || /^@(global|define) /u.test(property.key)) return property;
    const lookup = (name: string) => locals.get(property.section)?.get(name) ?? globals.get(name);
    const value = property.value.replace(/\$\{([^}]*)\}/gu, (raw, expression: string) => {
      const text = expression.trim();
      const unsupportedNames = new Set<string>();
      if (!/^[A-Za-z_][A-Za-z_0-9]*$/u.test(text) && lookup(text) !== undefined) unsupportedNames.add(text);
      for (const name of text.match(/[\p{L}\p{M}_][\p{L}\p{M}\p{N}_]*/gu) ?? []) {
        if (/[^\x00-\x7F]/u.test(name)) unsupportedNames.add(name);
      }
      for (const name of unsupportedNames) {
        const definition = lookup(name);
        report("RWMOD_MACRO_UNSUPPORTED_NAME", `原版静态宏插值无法引用名称「${name}」`, property,
          { name, expression, ...(definition === undefined ? {} : { definition: definitionSource(definition) }) }, false);
      }
      try {
        const expanded = expandMacro(expression, (name) => {
          const parts = name.split(".");
          if (parts.length === 2) {
            const value = values.get(`${parts[0] === "section" ? property.section : parts[0]}\0${parts[1]}`);
            return value === "IGNORE" ? undefined : value;
          }
          return lookup(name)?.value;
        });
        // 原版 Utility.formatNumber 将极小的算术结果转成指数形式，动态资源解析器会将负指数拆开。
        if (/^(?:addResourcesWithLogic|setResourcesWithLogic)$/iu.test(property.key)
          && /[*/+()^%\-]/u.test(expression) && Math.abs(Number(expanded)) > 0 && Math.abs(Number(expanded)) < 0.001) {
          report("RWMOD_MACRO_DYNAMIC_EXPONENT", `动态资源宏 ${raw} 的结果 ${expanded} 可能被原版写成负指数，建议拆开运算或直接写小数`,
            property, { expression, expanded }, false, "warning");
        }
        return expanded;
      } catch {
        report("RWMOD_MACRO_UNRESOLVED", `无法解析静态宏：${raw}`, property, { expression });
        return raw;
      }
    });
    return value === property.value ? property : { ...property, value };
  });
  return {
    path: entry.path,
    loadable: isLoadableEntry(entry),
    inheritanceOrder: order,
    sections: [...definitions.values()],
    properties: expanded.sort((left, right) => left.section.localeCompare(right.section, "en") || left.key.localeCompare(right.key, "en")),
    diagnostics,
  };
}

function expandMacro(expression: string, lookup: (name: string) => string | undefined): string {
  const math = /[*/+()^%\-]/u.test(expression);
  const substituted = expression.trim().replace(/[A-Za-z_][A-Za-z_.0-9]*/gu, (name) => {
    if (math && ["int", "cos", "sin", "sqrt", "tan"].includes(name)) return name;
    const value = lookup(name);
    if (value === undefined || value.includes("${") || (math && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(value))) throw new Error(name);
    return value;
  });
  if (!math) return substituted;
  // 原版只允许固定算术运算与函数，使用显式求值避免执行源码中的表达式。
  const tokens = substituted.match(/(?:\d+(?:\.\d*)?|\.\d+)|[a-z]+|[^\s]/gu) ?? [];
  let position = 0;
  const functions: Record<string, (value: number) => number> = { int: Math.trunc, sqrt: Math.sqrt,
    sin: (value) => Math.sin(value * Math.PI / 180), cos: (value) => Math.cos(value * Math.PI / 180),
    tan: (value) => Math.tan(value * Math.PI / 180) };
  function factor(): number {
    const token = tokens[position++];
    if (token === "+" || token === "-") return (token === "-" ? -1 : 1) * factor();
    let value: number;
    if (token === "(") {
      value = sum();
      if (tokens[position++] !== ")") throw new Error("macro");
    } else if (token !== undefined && Object.hasOwn(functions, token)) value = functions[token]!(factor());
    else if (token !== undefined && /^\d|^\./u.test(token)) value = Number(token);
    else throw new Error("macro");
    if (tokens[position] === "^") { position++; value **= factor(); }
    return value;
  }
  function term(): number {
    let value = factor();
    while (["*", "/", "%"].includes(tokens[position] ?? "")) {
      const operator = tokens[position++]; const next = factor();
      value = operator === "*" ? value * next : operator === "/" ? value / next : value % next;
    }
    return value;
  }
  function sum(): number {
    let value = term();
    while (["+", "-"].includes(tokens[position] ?? "")) { const operator = tokens[position++]; value += (operator === "-" ? -1 : 1) * term(); }
    return value;
  }
  const result = sum();
  if (position !== tokens.length || !Number.isFinite(result)) throw new Error("macro");
  return String(result);
}
