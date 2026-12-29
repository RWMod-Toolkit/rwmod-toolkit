import { nativeProject } from "./analysis.js";

import { normalizeRelativePath, pathKey } from "./paths.js";
import { resolveEffective } from "./effective.js";
import { projectPage, type PageResult, type PageInput } from "./project-query.js";
import type { EffectiveProperty, ProjectIndex } from "./types.js";

/**
 * 静态行动目录的查询选择器。目录只描述源码中可观察到的行动，不代替仿真器的运行时判定。
 */
export interface ProjectUnitActionsQuery {
  readonly path?: string;
  readonly unitName?: string;
  readonly name?: string;
  readonly symbolId?: string;
  readonly action?: string;
}

export type ActionPropertyEvidence = EffectiveProperty;

export interface StaticActionCondition {
  readonly raw: string | null;
  readonly evaluated: null;
  readonly isLogicBoolean: boolean;
  readonly literal: boolean | null;
}

export type ProjectActionKind = "action" | "hiddenAction" | "build";

export interface ProjectUnitAction {
  readonly actionId: string;
  readonly stableId: string;
  readonly kind: ProjectActionKind;
  readonly hidden: boolean;
  readonly section: string;
  readonly title: string | null;
  readonly description: string | null;
  /** `price` 的源码原文；不会把资源表达式计算成数值。 */
  readonly price: string | null;
  readonly productionTarget: string | null;
  readonly productionTargets: readonly string[];
  readonly visibleCondition: string | null;
  readonly lockedCondition: string | null;
  readonly visibility: StaticActionCondition;
  readonly lock: StaticActionCondition;
  readonly sourcePath: string;
  readonly sourcePaths: readonly string[];
  readonly inherited: boolean;
  readonly evidence?: readonly ActionPropertyEvidence[];
}

export interface ProjectBuildableUnit {
  readonly actionId: string;
  readonly stableId: string;
  readonly target: string;
  readonly targetRaw: string;
  readonly section: string;
  readonly sourcePath: string;
  readonly inherited: boolean;
  readonly evidence?: readonly ActionPropertyEvidence[];
}

export interface ProjectUnitActionsResult {
  readonly projectId: string;
  readonly projectHash: string;
  readonly static: true;
  readonly evaluation: "static";
  readonly logicBooleanEvaluated: false;
  readonly unit: {
    readonly name: string;
    readonly path: string;
    readonly symbolId: string | null;
  };
  readonly actions: readonly ProjectUnitAction[];
  readonly buildableUnits: readonly ProjectBuildableUnit[];
  readonly diagnostics: readonly ProjectIndex["diagnostics"][number][];
  readonly notes: readonly string[];
}

function lower(value: string): string {
  return value.toLocaleLowerCase("en");
}

function boolLiteral(value: string): boolean | null {
  const normalized = value.trim().toLocaleLowerCase("en");
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return null;
}

function splitTopLevel(value: string): readonly string[] {
  const result: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote !== undefined) {
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(" || character === "[") {
      depth += 1;
    } else if (character === ")" || character === "]") {
      depth = Math.max(0, depth - 1);
    } else if (character === "," && depth === 0) {
      const item = value.slice(start, index).trim();
      if (item.length > 0) result.push(item);
      start = index + 1;
    }
  }
  const last = value.slice(start).trim();
  if (last.length > 0) result.push(last);
  return result;
}

function findUnitPath(index: ProjectIndex, query: ProjectUnitActionsQuery): string {
  const selectors = [query.path, query.unitName ?? query.name, query.symbolId].filter(
    (value): value is string => value !== undefined,
  );
  if (selectors.length === 0) throw new Error("unit-actions 必须提供 path、unitName、name 或 symbolId");
  if (selectors.length > 1) throw new Error("unit-actions 只能提供一个单位选择器");

  if (query.path !== undefined) {
    const path = normalizeRelativePath(query.path);
    const file = index.configFiles.find((candidate) => pathKey(candidate.path) === pathKey(path));
    if (file === undefined) throw new Error(`项目中不存在配置文件：${path}`);
    return file.path;
  }
  if (query.symbolId !== undefined) {
    const symbol = index.symbols.find((candidate) => candidate.symbolId === query.symbolId && candidate.kind === "unit");
    if (symbol === undefined) throw new Error(`项目中不存在单位符号：${query.symbolId}`);
    return symbol.path;
  }

  const requestedName = query.unitName ?? query.name;
  if (requestedName === undefined) throw new Error("缺少单位名称");
  const normalizedName = lower(requestedName.normalize("NFC"));
  const matches: string[] = [];
  for (const file of index.configFiles) {
    const effective = resolveEffective(index, file.path, "core");
    const name = effective.properties.find((property) => lower(property.key) === "name");
    const aliases = effective.properties.find((property) => lower(property.key) === "altnames")?.value.split(",").map((alias) => lower(alias.trim().normalize("NFC"))) ?? [];
    if (effective.loadable && name !== undefined && (lower(name.value.normalize("NFC")) === normalizedName || aliases.includes(normalizedName))) matches.push(file.path);
  }
  if (matches.length === 0) throw new Error(`找不到单位：${requestedName}`);
  if (matches.length > 1) throw new Error(`单位名称不唯一：${requestedName}（${matches.join("、")}）`);
  return matches[0] as string;
}

export function queryProjectUnitActions(
  index: ProjectIndex,
  query: ProjectUnitActionsQuery,
): ProjectUnitActionsResult {
  return JSON.parse(nativeProject(index).unitActions(JSON.stringify(query)));
}

/** 只展示有效表达式及来源，不据此推断动作一定执行或转换时会触发 created。 */
export function queryActionEvidence(index: ProjectIndex, query: ProjectUnitActionsQuery, resource?: string) {
  const unitPath = findUnitPath(index, query);
  const source = resolveEffective(index, unitPath);
  const sections = (properties: readonly EffectiveProperty[]) => {
    const groups = new Map<string, EffectiveProperty[]>();
    for (const property of properties) {
      if (!groups.has(property.section)) groups.set(property.section, []);
      groups.get(property.section)!.push(property);
    }
    return groups;
  };
  const grouped = sections(source.properties);
  const section = query.action === undefined ? undefined : queryProjectUnitActions(index, query).actions[0]?.section;
  if (query.action && !section) throw new Error("没有找到指定行动");
  if (resource !== undefined) {
    if (!resource.trim()) throw new Error("请提供资源名");
    const matches = (value: string) => value.split(/[^\p{L}\p{N}_]+/u).some(token => lower(token) === lower(resource));
    const rows = [...grouped].flatMap(([name, props]) => {
      if (section && name !== section) return [];
      const relevant = props.filter(p => matches(p.value) || matches(p.key));
      if (!relevant.length) return [];
      return [{
        section: name, expressions: props.filter(p => relevant.includes(p) ||
          /^(?:isLocked[2-3]?|isVisible|frame|price|addResources(?:WithLogic)?|setResourcesWithLogic|requireConditional|autoTrigger|setUnitMemory)$/iu.test(p.key))
      }];
    });
    return { unitPath, resource, logicBooleanEvaluated: false, rows };
  }
  const trace = (groups: Map<string, EffectiveProperty[]>, roots: string[]) => {
    const reachable = new Set(roots);
    for (const name of reachable) {
      for (const p of groups.get(name) ?? []) {
        if (!/^(?:alsoTriggerAction|alsoQueueAction)$/iu.test(p.key)) continue;
        for (const call of splitTopLevel(p.value)) {
          for (const key of ["action_" + call, "hiddenAction_" + call]) if (groups.has(key)) reachable.add(key);
        }
      }
    }
    return [...reachable].flatMap(name => groups.get(name) ?? []).filter(p =>
      /^(?:convertTo|autoTriggerOnEvent|autoTrigger|requireConditional|isLocked[2-3]?|isVisible|alsoTriggerAction.*|alsoQueueAction.*|setUnitMemory|sendMessageTo|@copyFrom_skipThisSection)$/iu.test(p.key));
  };
  const writes = (props: EffectiveProperty[]) => props.filter(p => lower(p.key) === "setunitmemory").flatMap(p =>
    splitTopLevel(p.value).map(expression => {
      const key = expression.split("=")[0]!.trim();
      return { section: p.section, key, expression, constantSlot: /^[\p{L}\p{N}_]+(?:\[\d+\])?$/u.test(key) };
    }));
  const createdSections = (props: readonly EffectiveProperty[]) => props.filter(p =>
    lower(p.key) === "autotriggeronevent" && /(?:^|,)\s*created\s*(?:,|$)/iu.test(p.value)).map(p => p.section);
  const existing = writes(trace(grouped, createdSections(source.properties)));
  const rows = source.properties.filter(p => lower(p.key) === "convertto" && (!section || p.section === section)).map(convert => {
    const from = trace(grouped, [convert.section]);
    const before = writes(from);
    let targetPath;
    try { targetPath = findUnitPath(index, { unitName: convert.value }); }
    catch (error) { return { convert, from, before, unresolved: error instanceof Error ? error.message : String(error) }; }
    const target = resolveEffective(index, targetPath);
    const direct = trace(sections(target.properties), createdSections(target.properties));
    const initial = writes(direct);
    const review = initial.filter(p => !p.constantSlot || (!before.some(b => b.expression === p.expression)
      && !existing.some(b => b.section === p.section && b.expression === p.expression)));
    const skipped = target.properties.filter(p => p.key === "@copyFrom_skipThisSection" && boolLiteral(p.value) === true);
    return { convert, from, before, targetPath, direct, initial, review, skipped };
  });
  return { unitPath, logicBooleanEvaluated: false, rows };
}

export interface ProjectActionTimingQuery extends ProjectUnitActionsQuery, PageInput {
  readonly paths?: readonly string[];
}

interface TimingField {
  value: string;
  origin: "engineDefault" | "source";
  source: number | null;
}

interface TimingUnit {
  path: string;
  name: string;
  symbolId: string | null;
  defaults: {
    autoTriggerCheckRate: TimingField & { intervalTicks: number | null };
    autoTriggerCooldownTime: TimingField & { ticks: number | null; scope: "unitInstanceAfterTrigger" };
    autoTriggerCooldownTime_allowDangerousHighCPU: TimingField;
    autoTriggerCheckWhileNotBuilt: TimingField;
    updateUnitMemoryRate: TimingField & { ticks: number | null; scope: "unitInstanceMemoryUpdate"; updateSource: number | null };
  };
  actions: {
    actionId: string;
    stableId: string;
    section: string;
    check: TimingField & { scope: string; intervalTicks: number | null; conditionLiteral: boolean | null };
    fields: Record<string, TimingField>;
    gates: { key: string; timers: string[]; value: string; source: number }[];
  }[];
}

export interface ProjectActionTimingResult extends Pick<ProjectUnitActionsResult,
  "projectId" | "projectHash" | "static" | "evaluation" | "logicBooleanEvaluated"> {
  timing: PageResult<TimingUnit> & {
    sources: Pick<EffectiveProperty, "sourcePath" | "sourceSection" | "sourceKey" | "range" | "rawValue">[];
  };
}

export function queryProjectActionTiming(index: ProjectIndex, query: ProjectActionTimingQuery = {}): ProjectActionTimingResult {
  const { limit, offset } = projectPage(query);
  return JSON.parse(nativeProject(index).timing(JSON.stringify(query), query.paths, limit, offset));
}
