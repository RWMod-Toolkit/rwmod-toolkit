import type { ByteSpan } from "@rwmod/parser";
import { makeStableId } from "@rwmod/schema";
import { normalizeRelativePath, pathKey } from "./paths.js";
import { autoTriggerIntervalTicks, resolveEffective } from "./effective.js";
import { paginateProjectItems, type PageInput } from "./project-query.js";
import type { EffectiveProperty, IndexedConfigFile, ProjectIndex } from "./types.js";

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

interface SectionDefinition {
  readonly name: string;
  readonly path: string;
  readonly range: ByteSpan;
}

interface BuildGroup {
  readonly index: string;
  readonly sectionName: string;
  readonly sectionProperties: Map<string, EffectiveProperty>;
  readonly coreProperties: Map<string, EffectiveProperty>;
  readonly definition?: SectionDefinition;
}

const ACTION_PREFIXES = [
  { prefix: "hiddenaction_", kind: "hiddenAction" as const, hidden: true },
  { prefix: "action_", kind: "action" as const, hidden: false },
] as const;

const TITLE_KEYS = ["text", "displaytext", "displayname"] as const;
const DESCRIPTION_KEYS = ["description", "displaydescription"] as const;
const PRODUCTION_KEYS = ["convertto", "spawnunits", "produceunits", "produceunit", "unittype"] as const;

function lower(value: string): string {
  return value.toLocaleLowerCase("en");
}

function propertyMap(properties: readonly EffectiveProperty[]): Map<string, EffectiveProperty> {
  return new Map(properties.map((property) => [lower(property.key), property]));
}

function firstProperty(
  properties: ReadonlyMap<string, EffectiveProperty>,
  keys: readonly string[],
): EffectiveProperty | undefined {
  for (const key of keys) {
    const property = properties.get(lower(key));
    if (property !== undefined) return property;
  }
  return undefined;
}

function boolLiteral(value: string): boolean | null {
  const normalized = value.trim().toLocaleLowerCase("en");
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return null;
}

function condition(value: string | null): StaticActionCondition {
  const literal = value === null ? null : boolLiteral(value);
  return {
    raw: value,
    evaluated: null,
    isLogicBoolean: value !== null && literal === null,
    literal,
  };
}

/** 在引号和括号内不拆分，保留 RWMod 资源/单位表达式原文。 */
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

function sourcePaths(properties: readonly ActionPropertyEvidence[], fallback: string): readonly string[] {
  const paths = new Set<string>([fallback]);
  for (const property of properties) {
    paths.add(property.sourcePath);
    for (const overridden of property.overridden) paths.add(overridden.sourcePath);
  }
  return [...paths].sort((left, right) => left.localeCompare(right, "en"));
}

function primarySourcePath(
  primary: EffectiveProperty | undefined,
  paths: readonly string[],
  fallback: string,
): string {
  return primary?.sourcePath ?? paths[0] ?? fallback;
}

function preferredProperty(
  groups: readonly (ReadonlyMap<string, EffectiveProperty>)[],
  keys: readonly string[],
  inheritanceOrder: readonly string[],
): EffectiveProperty | undefined {
  const rank = new Map(inheritanceOrder.map((path, index) => [pathKey(path), index]));
  const candidates: EffectiveProperty[] = [];
  for (const group of groups) {
    for (const key of keys) {
      const property = group.get(lower(key));
      if (property !== undefined) candidates.push(property);
    }
  }
  candidates.sort((left, right) => {
    const rankDifference = (rank.get(pathKey(right.sourcePath)) ?? -1) - (rank.get(pathKey(left.sourcePath)) ?? -1);
    if (rankDifference !== 0) return rankDifference;
    return left.range.startByte - right.range.startByte;
  });
  return candidates[0];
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

function actionFromSection(
  index: ProjectIndex,
  unitPath: string,
  sectionName: string,
  properties: readonly EffectiveProperty[],
  definition: SectionDefinition | undefined,
): ProjectUnitAction {
  const normalized = lower(sectionName);
  const prefix = ACTION_PREFIXES.find((candidate) => normalized.startsWith(candidate.prefix));
  if (prefix === undefined) throw new Error(`不是行动节：${sectionName}`);
  const sectionProperties = propertyMap(properties);
  const title = firstProperty(sectionProperties, TITLE_KEYS);
  const description = firstProperty(sectionProperties, DESCRIPTION_KEYS);
  const price = firstProperty(sectionProperties, ["price"]);
  const visible = firstProperty(sectionProperties, ["isvisible"]);
  const locked = firstProperty(sectionProperties, ["islocked"]);
  const production = firstProperty(sectionProperties, PRODUCTION_KEYS);
  const evidence = properties;
  const fallbackPath = definition?.path ?? unitPath;
  const paths = sourcePaths(evidence, fallbackPath);
  const actionId = sectionName.slice(prefix.prefix.length);
  const stableId = makeStableId("project-action", {
    projectId: index.config.projectId,
    path: unitPath,
    section: sectionName,
    kind: prefix.kind,
  });
  const targets = production === undefined ? [] : splitTopLevel(production.value);
  return {
    actionId,
    stableId,
    kind: prefix.kind,
    hidden: prefix.hidden,
    section: sectionName,
    title: title?.value ?? null,
    description: description?.value ?? null,
    price: price?.rawValue ?? null,
    productionTarget: production?.value ?? null,
    productionTargets: targets,
    visibleCondition: visible?.value ?? null,
    lockedCondition: locked?.value ?? null,
    visibility: condition(visible?.value ?? null),
    lock: condition(locked?.value ?? null),
    sourcePath: primarySourcePath(title ?? description ?? price ?? visible ?? locked ?? production, paths, fallbackPath),
    sourcePaths: paths,
    inherited: paths.some((path) => pathKey(path) !== pathKey(unitPath)),
    evidence,
  };
}

function buildGroups(
  properties: readonly EffectiveProperty[],
  definitions: ReadonlyMap<string, SectionDefinition>,
): readonly BuildGroup[] {
  const groups = new Map<string, {
    sectionName: string;
    sectionProperties: Map<string, EffectiveProperty>;
    coreProperties: Map<string, EffectiveProperty>;
  }>();
  const add = (index: string, sectionName: string, target: "section" | "core", key: string, property: EffectiveProperty): void => {
    const current = groups.get(index) ?? { sectionName, sectionProperties: new Map(), coreProperties: new Map() };
    if (target === "section") current.sectionProperties.set(lower(key), property);
    else current.coreProperties.set(lower(key), property);
    if (target === "section") current.sectionName = sectionName;
    groups.set(index, current);
  };

  for (const property of properties) {
    const sectionMatch = /^canbuild_(.+)$/iu.exec(property.section);
    if (sectionMatch?.[1] !== undefined) {
      add(sectionMatch[1], property.section, "section", property.key, property);
      continue;
    }
    if (lower(property.section) !== "core") continue;
    const keyMatch = /^canbuild_(\d+)(?:_(.+))?$/iu.exec(property.key);
    if (keyMatch?.[1] !== undefined) {
      add(keyMatch[1], `canBuild_${keyMatch[1]}`, "core", keyMatch[2] ?? "", property);
    }
  }

  return [...groups.entries()]
    .sort(([left], [right]) => Number(left) - Number(right) || left.localeCompare(right, "en"))
    .map(([index, group]) => {
      const definition = definitions.get(lower(group.sectionName));
      return definition === undefined
        ? {
            index,
            sectionName: group.sectionName,
            sectionProperties: group.sectionProperties,
            coreProperties: group.coreProperties,
          }
        : {
            index,
            sectionName: group.sectionName,
            sectionProperties: group.sectionProperties,
            coreProperties: group.coreProperties,
            definition,
          };
    });
}

function buildAction(
  index: ProjectIndex,
  unitPath: string,
  group: BuildGroup,
  inheritanceOrder: readonly string[],
): { readonly action: ProjectUnitAction; readonly buildableUnits: readonly ProjectBuildableUnit[] } {
  const groups = [group.sectionProperties, group.coreProperties];
  const name = preferredProperty(groups, ["name"], inheritanceOrder);
  const text = preferredProperty(groups, TITLE_KEYS, inheritanceOrder);
  const description = preferredProperty(groups, DESCRIPTION_KEYS, inheritanceOrder);
  const price = preferredProperty(groups, ["price"], inheritanceOrder);
  const visible = preferredProperty(groups, ["isvisible"], inheritanceOrder);
  const locked = preferredProperty(groups, ["islocked"], inheritanceOrder);
  const allProperties = [...group.coreProperties.values(), ...group.sectionProperties.values()]
    .sort((left, right) => left.range.startByte - right.range.startByte || left.key.localeCompare(right.key, "en"));
  const evidence = allProperties;
  const fallbackPath = group.definition?.path ?? unitPath;
  const paths = sourcePaths(evidence, fallbackPath);
  const actionId = group.sectionName;
  const stableId = makeStableId("project-action", {
    projectId: index.config.projectId,
    path: unitPath,
    section: group.sectionName,
    kind: "build",
  });
  const rawTarget = name?.value ?? null;
  const targets = rawTarget === null ? [] : splitTopLevel(rawTarget);
  const action: ProjectUnitAction = {
    actionId,
    stableId,
    kind: "build",
    hidden: false,
    section: group.sectionName,
    title: text?.value ?? null,
    description: description?.value ?? null,
    price: price?.rawValue ?? null,
    productionTarget: rawTarget,
    productionTargets: targets,
    visibleCondition: visible?.value ?? null,
    lockedCondition: locked?.value ?? null,
    visibility: condition(visible?.value ?? null),
    lock: condition(locked?.value ?? null),
    sourcePath: primarySourcePath(name ?? text ?? description ?? price ?? visible ?? locked, paths, fallbackPath),
    sourcePaths: paths,
    inherited: paths.some((path) => pathKey(path) !== pathKey(unitPath)),
    evidence,
  };
  const buildableUnits = targets.map((target) => ({
    actionId,
    stableId: makeStableId("project-buildable-unit", {
      projectId: index.config.projectId,
      path: unitPath,
      actionId,
      target,
    }),
    target,
    targetRaw: rawTarget ?? "",
    section: group.sectionName,
    sourcePath: action.sourcePath,
    inherited: action.inherited,
    evidence,
  }));
  return { action, buildableUnits };
}

function unitSymbolId(index: ProjectIndex, path: string, name: string): string | null {
  return index.symbols.find(
    (symbol) => symbol.kind === "unit" && pathKey(symbol.path) === pathKey(path) && symbol.name === name,
  )?.symbolId ?? null;
}

export function queryProjectUnitActions(
  index: ProjectIndex,
  query: ProjectUnitActionsQuery,
): ProjectUnitActionsResult {
  const unitPath = findUnitPath(index, query);
  const effective = resolveEffective(index, unitPath);
  const coreName = effective.properties.find(
    (property) => lower(property.section) === "core" && lower(property.key) === "name",
  );
  if (coreName === undefined || coreName.value.trim().length === 0) {
    throw new Error(`配置文件不是可定位的单位：${unitPath} 缺少有效 [core] name`);
  }

  const definitions = new Map(effective.sections.map((section) => [section.name, section]));
  if (!effective.loadable) throw new Error(`配置入口未被原版加载：${unitPath}`);
  const grouped = new Map<string, EffectiveProperty[]>();
  for (const property of effective.properties) {
    const key = property.section;
    const values = grouped.get(key) ?? [];
    values.push(property);
    grouped.set(key, values);
  }
  const actionSections = new Set<string>();
  for (const [section, properties] of grouped) {
    if (/^(?:action_|hiddenAction_)/u.test(section) && properties.some((property) => !property.key.startsWith("@"))) actionSections.add(section);
  }

  const actions: ProjectUnitAction[] = [];
  for (const normalizedSection of [...actionSections].sort((left, right) => left.localeCompare(right, "en"))) {
    const displayName = definitions.get(normalizedSection)?.name
      ?? grouped.get(normalizedSection)?.[0]?.section
      ?? normalizedSection;
    actions.push(actionFromSection(
      index,
      unitPath,
      displayName,
      grouped.get(normalizedSection) ?? [],
      definitions.get(normalizedSection),
    ));
  }

  const groups = buildGroups(effective.properties, new Map([...definitions].map(([name, definition]) => [lower(name), definition])));
  const buildableUnits: ProjectBuildableUnit[] = [];
  for (const group of groups) {
    const built = buildAction(index, unitPath, group, effective.inheritanceOrder);
    actions.push(built.action);
    buildableUnits.push(...built.buildableUnits);
  }
  actions.sort((left, right) => left.actionId.localeCompare(right.actionId, "en") || left.kind.localeCompare(right.kind, "en"));
  buildableUnits.sort((left, right) => left.target.localeCompare(right.target, "en") || left.actionId.localeCompare(right.actionId, "en"));

  const detail = query.action === undefined ? undefined : (action: ProjectUnitAction) => [action.actionId, action.stableId, action.section].includes(query.action!);
  const selected = detail === undefined ? actions : actions.filter(detail);
  if (detail !== undefined && selected.length !== 1) throw new Error(`行动选择器匹配 ${selected.length} 项：${query.action}${selected.length === 0 ? "" : `，候选 ${selected.map((action) => `${action.section} (${action.stableId})`).join("、")}`}`);
  const candidateIds = new Set(selected.map((action) => action.actionId));
  const notes = [
    "这是基于源码、copyFrom 和目录 all-units.template 展开的静态目录。",
    "可见性、锁定、价格和生产条件中的 LogicBoolean 未在静态阶段求值；请用 Simulator Session 验证运行时结果。",
  ];
  return {
    projectId: index.config.projectId,
    projectHash: index.projectHash,
    static: true,
    evaluation: "static",
    logicBooleanEvaluated: false,
    unit: {
      name: coreName.value,
      path: unitPath,
      symbolId: unitSymbolId(index, unitPath, coreName.value),
    },
    actions: detail === undefined ? selected.map(({ evidence: _evidence, ...action }) => action) : selected,
    buildableUnits: buildableUnits.filter((unit) => candidateIds.has(unit.actionId)).map(({ evidence: _evidence, ...unit }) => unit),
    diagnostics: effective.diagnostics,
    notes,
  };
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

const TIMING_KEYS = new Set(["autoTrigger", "autoTriggerCheckRate", "autoTriggerOnEvent", "requireConditional",
  "resetCustomTimer", "addActionCooldownTime", "addActionCooldownApplyToActions", "addAllActionCooldownsTime", "addAllActionCooldownsFor"]);
const TIME_GATE = /\bself\.(customTimer|timeAlive|lastConverted|hasTakenDamage)\s*\(/giu;

function applied(property: EffectiveProperty | undefined): EffectiveProperty | undefined {
  return property?.value === "IGNORE" ? undefined : property;
}

function timeTicks(value: string): number | null {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(s?)$/u.exec(value);
  if (match === null) return null;
  const ticks = Math.fround(Math.fround(Number(match[1])) * (match[2] === "s" ? 60 : 1));
  return Number.isFinite(ticks) ? ticks : null;
}

/** 返回一页单位与共享来源表，源码原文在同一页只出现一次。 */
export function queryProjectActionTiming(index: ProjectIndex, query: ProjectActionTimingQuery = {}) {
  const { paths, action, limit, offset } = query;
  const single = [query.path, query.unitName, query.name, query.symbolId].some((value) => value !== undefined);
  if (paths !== undefined && single) throw new Error("批量单位路径不能和单个单位选择器同时使用");
  const unitPaths = paths !== undefined ? paths.map((path) => findUnitPath(index, { path }))
    : single ? [findUnitPath(index, query)]
    : index.symbols.filter((symbol) => symbol.kind === "unit" && symbol.metadata["loadable"] === true).map((symbol) => symbol.path);
  const page = paginateProjectItems([...new Set(unitPaths)].sort((left, right) => left.localeCompare(right, "en")), {
    ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }),
  });
  const sources: Pick<EffectiveProperty, "sourcePath" | "sourceSection" | "sourceKey" | "range" | "rawValue">[] = [];
  const sourceIds = new Map<string, number>();
  const source = (property: EffectiveProperty): number => {
    const identity = `${property.sourcePath}\0${property.range.startByte}\0${property.range.endByte}`;
    const existing = sourceIds.get(identity);
    if (existing !== undefined) return existing;
    const id = sources.length;
    const { sourcePath, sourceSection, sourceKey, range, rawValue } = property;
    sources.push({ sourcePath, sourceSection, sourceKey, range, rawValue });
    sourceIds.set(identity, id);
    return id;
  };
  const field = (property: EffectiveProperty | undefined, fallback: string) => {
    const value = applied(property);
    return value === undefined ? { value: fallback, origin: "engineDefault" as const, source: null }
      : { value: value.value, origin: "source" as const, source: source(value) };
  };
  const items = page.items.map((path) => {
    const effective = resolveEffective(index, path);
    const core = new Map(effective.properties.filter((property) => property.section === "core").map((property) => [property.key, property]));
    const name = core.get("name")?.value;
    if (!effective.loadable || name === undefined) throw new Error(`配置入口未定义可加载单位：${path}`);
    const cooldown = field(core.get("autoTriggerCooldownTime"), "60");
    const cadence = field(core.get("autoTriggerCheckRate"), "everyFrame");
    const memoryRate = field(core.get("updateUnitMemoryRate"), "60");
    const memory = applied(core.get("updateUnitMemory"));
    const groups = new Map<string, Map<string, EffectiveProperty>>();
    for (const property of effective.properties) {
      if (!applied(property)) continue;
      let section = property.section;
      let key = property.key;
      if (section === "core") {
        const legacy = /^(action_(?:[0-9]|[1-4][0-9]|50))_(.+)$/u.exec(key);
        if (legacy?.[1] === undefined || legacy[2] === undefined) continue;
        section = `core/${legacy[1]}`;
        key = legacy[2];
      }
      if (!/^(?:core\/action_|action_|hiddenAction_)/u.test(section)) continue;
      const group = groups.get(section) ?? new Map();
      group.set(key, property);
      groups.set(section, group);
    }
    const actions = [...groups].flatMap(([section, properties]) => {
      const name = section.split("/").at(-1)!;
      const prefix = ACTION_PREFIXES.find((entry) => lower(name).startsWith(entry.prefix));
      if (prefix === undefined) return [];
      const actionId = name.slice(prefix.prefix.length);
      const stableId = makeStableId("project-action", { projectId: index.config.projectId, path, section, kind: prefix.kind });
      if (action !== undefined && ![section, stableId, actionId].includes(action)) return [];
      const fields = Object.fromEntries([...properties].filter(([key]) => TIMING_KEYS.has(key)).map(([key, property]) => [key, field(property, "")]));
      const gates = [...properties].flatMap(([key, property]) => {
        if (/^(?:text|description|displayText|displayDescription)(?:_|$)/iu.test(key) && !property.value.includes("%{")) return [];
        const timers = [...new Set([...property.value.matchAll(TIME_GATE)].map((match) => match[1]))];
        return timers.length === 0 ? [] : [{ key, timers, value: property.value, source: source(property) }];
      });
      if (Object.keys(fields).length === 0 && gates.length === 0 && action === undefined) return [];
      const ownRate = properties.get("autoTriggerCheckRate");
      const check = ownRate === undefined ? cadence : field(ownRate, "everyFrame");
      const condition = properties.get("autoTrigger");
      return [{ actionId, stableId, section, check: { ...check, scope: ownRate === undefined ? "unitDefault" : "actionOverride",
        intervalTicks: condition === undefined ? null : autoTriggerIntervalTicks(check.value), conditionLiteral: condition === undefined ? null : boolLiteral(condition.value) }, fields, gates }];
    });
    if (action !== undefined && (single || paths?.length === 1) && actions.length !== 1) throw new Error(`行动选择器匹配 ${actions.length} 项：${action}`);
    return { path, name, symbolId: unitSymbolId(index, path, name),
      defaults: {
        autoTriggerCheckRate: { ...cadence, intervalTicks: autoTriggerIntervalTicks(cadence.value) },
        autoTriggerCooldownTime: { ...cooldown, ticks: timeTicks(cooldown.value), scope: "unitInstanceAfterTrigger" as const },
        autoTriggerCooldownTime_allowDangerousHighCPU: field(core.get("autoTriggerCooldownTime_allowDangerousHighCPU"), "false"),
        autoTriggerCheckWhileNotBuilt: field(core.get("autoTriggerCheckWhileNotBuilt"), "false"),
        updateUnitMemoryRate: { ...memoryRate, ticks: timeTicks(memoryRate.value), scope: "unitInstanceMemoryUpdate" as const,
          updateSource: memory === undefined ? null : source(memory) },
      },
      actions,
    };
  });
  return { projectId: index.config.projectId, projectHash: index.projectHash, static: true as const, evaluation: "static" as const,
    logicBooleanEvaluated: false as const, timing: { ...page, items, sources } };
}
