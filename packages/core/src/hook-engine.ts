import { dirname, matchesGlob } from "node:path";
import { applyTextEdits, setPropertyEdit, type TextEdit } from "@rwmod/parser";
import { sha256 } from "@rwmod/schema";
import type { ChangeOperation, ChangePlan, HookTarget, HookRead, HookToolResult, JsonValue } from "@rwmod/schema";
import { inheritancePath, resolveEffective } from "./effective.js";
import { scanProject } from "./scan.js";
import { pathKey, normalizeMutableProjectPath, normalizeRelativePath } from "./paths.js";
import { calculate } from "./hook-compute.js";
import { collectionMatcher, collectionFiles, fileReferences, blocked, configFile, HookError, lower, readTarget, selectInput, selectorKey, text, type CollectionStats, type TargetValue } from "./hook-selectors.js";
import {
  attest,
  digest,
  explainRule,
  expandHookTargets,
  hookList,
  json,
  loadHooks,
  saveRegistry,
  saveUnchangedCache,
  rememberTarget,
  registryFile,
  summary,
  targetId,
  type ExplainOptions,
  type HookContext,
  type HookTrigger,
  type InstalledRule,
} from "./hook-registry.js";
import type { ProjectIndex } from "./types.js";

type Input = Extract<HookRead, { mode: "effective" | "collection" }>;

type Evidence = {
  consumer: string;
  section?: string | undefined;
  key?: string | undefined;
  inheritance: string[];
  reason: string;
};
type Dependency = (target: HookTarget) => Evidence | undefined;

function effectiveDependencies(index: ProjectIndex, s: Input): Dependency {
  const matches = s.mode === "collection" ? collectionMatcher(s)
    : (section: string, key: string) => lower(section) === lower(s.section) && lower(key) === lower(s.key);
  const scope = s.mode === "collection" ? collectionFiles(index, s.path) : [configFile(index, s.path)];
  const byPath = new Map<string, Dependency[]>();
  let unknown: Evidence | undefined;
  for (const file of scope) {
    if (!file) continue;
    const consumer = file.path;
    const result = resolveEffective(index, consumer);
    const effective = s.mode !== "collection" || result.loadable || s.includeTemplates || s.targetKind;
    const reads = new Map<string, {section: string; key: string; reason: string}>();
    const sources = new Map<string, {section: string; key: string; reason: string}>();
    const sections = new Set<string>();
    const referencePaths = new Set<string>();
    const keyId = (section: string, key: string) => lower(section + "\0" + key);
    if (s.mode === "collection" && s.targetKind) {
      const ids = new Set<string>();
      for (const ref of fileReferences(index, consumer)) {
        if (ref.effective === false || ref.targetKind !== s.targetKind || !matches(ref.section ?? "", ref.propertyKey ?? "")) continue;
        referencePaths.add(pathKey(ref.path));
        for (const id of ref.resolvedSymbolIds) ids.add(id);
        if (!ref.resolvedSymbolIds.length && !ref.external)
          unknown ??= { consumer, section: ref.section, key: ref.propertyKey, inheritance: [consumer], reason: "unresolvedReference" };
      }
      for (const symbol of index.symbols) if (ids.has(symbol.symbolId)) referencePaths.add(pathKey(symbol.path));
    }
    if (effective) for (const p of result.properties) {
      if (!matches(p.section, p.key)) continue;
      const position = { section: p.section, key: p.key };
      sections.add(lower(p.section));
      reads.set(keyId(p.sourceSection, p.sourceKey), { ...position, reason: "effectiveKey" });
      sources.set(pathKey(p.sourcePath), { ...position, reason: "effectiveSource" });
      for (const expr of p.rawValue.matchAll(/\$\{([^}]*)\}/gu)) {
        for (const [name] of expr[1]!.matchAll(/[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)?/gu)) {
          const [section, key] = name.split(".");
          reads.set(key ? keyId(section === "section" ? p.section : section!, key) : lower(name),
            { ...position, reason: "macro" });
        }
      }
    }
    // 仅沿被读节的拷贝链传播。隐藏行动中引用的独立模板不影响其它节。
    if (effective) {
      const sectionMatches = s.mode === "collection" ? collectionMatcher({ ...s, key: undefined })
        : (name: string) => lower(name) === lower(s.section);
      const lookup = new Map(result.properties.filter(p => p.key === "@copyFromSection" && p.value !== "IGNORE").map(p => [lower(p.section), p]));
      for (const p of lookup.values()) if (sectionMatches(p.section)) sections.add(lower(p.section));
      for (const name of sections) {
        const directive = lookup.get(name);
        if (!directive) continue;
        for (const parent of directive.value.split(",")) sections.add(lower(parent.trim()));
      }
    }
    const paths = new Set(result.inheritanceOrder.map(pathKey));
    for (const path of result.inheritanceOrder) {
      for (const ref of fileReferences(index, path)) {
        if (ref.kind !== "fileInherits" || ref.effective === false || ref.external || ref.resolvedSymbolIds.length) continue;
        if (ref.indirect || ref.target.includes("${"))
          unknown ??= { consumer, section: ref.section, key: ref.propertyKey, inheritance: [consumer, path], reason: "dynamicParent" };
        else paths.add(pathKey(ref.target));
      }
    }
    for (const path of referencePaths) paths.add(path);
    const onTarget: Dependency = t => {
      const key = pathKey(t.path);
      const direct = pathKey(consumer) === key;
      const at = (reason: string, section = s.section, property = s.key): Evidence => ({
        consumer, section, key: property, reason, inheritance: inheritancePath(index, consumer, t.path),
      });
      if (referencePaths.has(key)) return at("reference");
      if (t.ownership === "key" && direct && lower(t.key) === "dont_load") return at("entryFlag", t.section, t.key);
      if (!effective) return;
      if (t.ownership === "block" || t.ownership === "line") return at("unboundedRegion");
      function property(section: string, name: string) {
        const macro = /^@(?:global|define)\s+(.+)$/iu.exec(name)?.[1];
        const cause = reads.get(keyId(section, name)) ?? (macro ? reads.get(lower(macro)) : undefined);
        if (cause) return at(cause.reason, cause.section, cause.key);
        if (matches(section, name)) return at("matchedKey", section, name);
        if (section.includes("${") || name.includes("${")) return at("dynamicSelector", section, name);
        if (/^copyFrom$/iu.test(name) && lower(section) === "core") return at("parentDirective", section, name);
        if ((sections.has(lower(section)) || (s.mode === "collection" && (!s.section || matchesGlob(section, s.section))) ||
            (s.mode === "effective" && lower(section) === lower(s.section))) && /^@copyFrom(?:Section|_skipThisSection)$/iu.test(name))
          return at("sectionDirective", section, name);
        return undefined;
      }
      if (t.ownership === "key") return property(t.section, t.key);
      const source = sources.get(key);
      if (source) return at(source.reason, source.section, source.key);
      // 整文件按当前实际提供的属性建边。新增或替换后的内容由候选图再次核对。
      for (const node of configFile(index, t.path)?.document.nodes ?? []) {
        if (node.kind === "section" && node.name.includes("${")) return at("dynamicSection", node.name);
        if (node.kind !== "property" || !node.section) continue;
        const cause = property(node.section, node.key);
        if (cause) return cause;
      }
      return undefined;
    };
    for (const path of paths) {
      const readers = byPath.get(path) ?? [];
      readers.push(onTarget);
      byPath.set(path, readers);
    }
  }
  return t => {
    for (const reader of byPath.get(pathKey(t.path)) ?? []) {
      const evidence = reader(t);
      if (evidence) return evidence;
    }
    if (unknown) return unknown;
    const path = pathKey(t.path);
    if (path === "all-units.template" || path.endsWith("/all-units.template")) {
      const file = scope.find(f => f && pathKey(f.path).startsWith(path.slice(0, path.lastIndexOf("/") + 1)));
      if (file && !byPath.has(path)) return { consumer: file.path, section: s.section, key: s.key, inheritance: [file.path, t.path], reason: "directoryTemplate" };
    }
    if (s.mode === "effective" && !scope[0] && path === pathKey(s.path))
      return { consumer: s.path, section: s.section, key: s.key, inheritance: [s.path], reason: "missingConsumer" };
    return undefined;
  };
}

function depends(index: ProjectIndex, s: HookRead, t: HookTarget) {
  if (s.mode === "data") return false;
  if (s.mode === "collection") {
    if (!matchesGlob(t.path, s.path)) return false;
    return t.ownership !== "key" || collectionMatcher(s)(t.section, t.key);
  }
  const same = pathKey(s.path) === pathKey(t.path);
  if (!same) return false;
  if (s.mode === "raw" && t.ownership === "key")
    return (
      lower(s.section) === lower(t.section) &&
      lower(s.key) === lower(t.key) &&
      (s.sectionOccurrence ?? 1) === (t.sectionOccurrence ?? 1) &&
      (s.occurrence ?? 1) === (t.occurrence ?? 1)
    );
  if (t.ownership === "file") return true;
  if (s.mode === "effective") return true;
  const r = readTarget(index, { ...s, ownership: s.mode === "raw" ? "key" : s.mode, missing: "skip" } as HookTarget).range;
  const w = readTarget(index, t).range;
  return !r || !w || (r.startByte < w.endByte && w.startByte < r.endByte);
}

function ordered(index: ProjectIndex, rules: InstalledRule[], check: boolean, inactive: InstalledRule[], inspect = false) {
  const graph = new Map<string, Set<string>>();
  const edges = new Map<string, Evidence & { read: string; write: string; path: string }>();
  const readers = new Map<string, Dependency>();
  const writers = [...rules, ...inactive].filter(item => item.rule.kind === "derive");
  const skipped = new Map<string, string>();
  for (const { rule } of rules) {
    if (check && rule.compute.op === "tool") {
      skipped.set(rule.id, "externalTool");
      continue;
    }
    const deps = new Set(rule.dependsOn);
    for (const { rule: other } of writers) {
      for (const s of rule.reads) {
        const selector = selectorKey(s);
        if (!readers.has(selector)) readers.set(selector, s.mode === "effective" || (s.mode === "collection" && (s.effective || s.targetKind))
          ? effectiveDependencies(index, s) : t => depends(index, s, t) ? {
              consumer: t.path, inheritance: [t.path], reason: "direct",
              ...("section" in s ? { section: s.section, key: s.key } : {}),
            } : undefined);
        for (const target of other.writes) {
          const evidence = readers.get(selector)!(target);
          if (!evidence) continue;
          deps.add(other.id);
          edges.set(rule.id + "\0" + other.id, { read: s.as, write: target.as, path: target.path, ...evidence });
          break;
        }
        if (edges.has(rule.id + "\0" + other.id)) break;
      }
    }
    graph.set(rule.id, deps);
  }
  const dependencies = [...graph].flatMap(([reader, deps]) => [...deps].map(writer =>
    ({ reader, writer, reason: "declared", ...edges.get(reader + "\0" + writer) })));
  if (check) {
    for (let previous = -1; previous !== skipped.size;) {
      previous = skipped.size;
      for (const [id, deps] of graph) {
        if (skipped.has(id)) continue;
        const dependency = [...deps].find(dep => skipped.has(dep));
        if (dependency) skipped.set(id, "dependency:" + dependency);
      }
    }
  }
  // 检查规则在所有可执行的派生之后读取，不把纯排序边当作数据依赖。
  for (const { rule } of rules) if (rule.kind === "check" && !skipped.has(rule.id))
    for (const { rule: dep } of rules) if (dep.kind === "derive" && !skipped.has(dep.id)) graph.get(rule.id)!.add(dep.id);
  const levels = new Map<string, number>();
  const stack: string[] = [];
  function visit(id: string): number {
    if (levels.has(id)) return levels.get(id)!;
    if (stack.includes(id)) {
      const cycle = [...stack.slice(stack.indexOf(id)), id];
      blocked("钩子依赖环：" + cycle.join(" → "), { edges: cycle.slice(1).map((dep, i) => ({
        reader: cycle[i], writer: dep, reason: "declared", ...edges.get(cycle[i] + "\0" + dep),
      })) });
    }
    const deps = graph.get(id);
    if (!deps) blocked("规则缺少已启用的依赖：" + id, { reader: stack.at(-1), dependency: id, ...edges.get(stack.at(-1) + "\0" + id) });
    stack.push(id);
    const depth = Math.max(0, ...[...deps].map((dep) => visit(dep) + 1));
    stack.pop();
    levels.set(id, depth);
    return depth;
  }
  const layers: InstalledRule[][] = [];
  try {
    for (const r of [...rules].sort((a, b) => a.rule.id.localeCompare(b.rule.id, "en"))) {
      if (skipped.has(r.rule.id)) continue;
      (layers[visit(r.rule.id)] ??= []).push(r);
    }
  } catch (error) {
    if (!inspect || !(error instanceof HookError)) throw error;
    return { layers, skipped, dependencies, issue: { message: error.message, ...error.details } };
  }
  return { layers, skipped, dependencies };
}

function targetQuery(index: ProjectIndex, options: ExplainOptions) {
  const { target, unit, section, key } = options;
  const paths = unit ? index.symbols.filter(s => s.kind === "unit" && lower(s.name) === lower(unit)).map(s => s.path) : [];
  if (unit && configFile(index, unit)) paths.push(unit);
  const consumers = [...new Set(paths)].map(path => resolveEffective(index, path));
  const property = (s?: string, k?: string) =>
    (!section || (s && lower(s) === lower(section))) && (!key || (k && lower(k) === lower(key)));
  const matches = (t: HookTarget) => {
    if (target && t.as !== target && t.path !== target) return false;
    if (unit && !consumers.some(c => c.inheritanceOrder.includes(t.path))) return false;
    if (!section && !key) return true;
    if (t.ownership === "key") {
      if (property(t.section, t.key)) return true;
      if (!consumers.length || key && lower(key) !== lower(t.key)) return false;
    }
    let range;
    try { range = readTarget(index, t).range; }
    catch (error) {
      if (!(error instanceof HookError)) throw error;
      // 无法确定范围时让该规则进入详情并报告异常，其他写槽仍可查询。
      return true;
    }
    // 节复制后的消费键与写槽名称可能不同，按来源字节范围追溯覆盖链。
    if (range && consumers.some(c => c.properties.some(p => property(p.section, p.key) &&
      [p, ...p.overridden].some(source => source.sourcePath === t.path &&
        source.range.startByte >= range.startByte && source.range.endByte <= range.endByte)))) return true;
    if (t.ownership === "key") return false;
    return range && configFile(index, t.path)?.document.nodes.some(n => n.kind === "property" &&
      n.valueRange.startByte >= range.startByte && n.valueRange.endByte <= range.endByte && property(n.section, n.key));
  };
  return { matches, consumers: consumers.map(c => ({
    path: c.path, inheritance: c.inheritanceOrder,
    properties: c.properties.filter(p => property(p.section, p.key)).slice(0, options.limit ?? 10),
  })) };
}

async function inspectRules(index: ProjectIndex, id: string | undefined, options: ExplainOptions, explain: boolean) {
  const ctx = await loadHooks(index, "check");
  const all = ctx?.rules ?? [];
  const { layers, dependencies, issue } = ordered(index, all, false, [], true);
  const { matches, consumers } = targetQuery(index, options);
  const filtered = options.unit || options.section || options.key || options.target;
  const selected = all.filter(item => (!id || id === item.rule.id || id === item.binding.id) &&
    (!filtered || item.rule.writes.some(matches)));
  if (!selected.length && explain) blocked("未找到启用的规则、包或指定目标", { id, ...options });
  const paths = new Map(selected.map(({ rule }) => [rule.id, [rule.id]]));
  for (const [reader, chain] of paths) {
    for (const edge of dependencies) if (edge.reader === reader && !paths.has(edge.writer))
      paths.set(edge.writer, [edge.writer, ...chain]);
  }
  const details = all.filter(item => paths.has(item.rule.id)).map(item => {
    const { rule } = item;
    const targets = rule.writes.filter(matches);
    const layer = layers.findIndex(items => items.includes(item));
    const fields = { id: rule.id, layer, chain: paths.get(rule.id), reads: rule.reads, writes: rule.writes };
    try {
      const { hashes, inputs, missing } = projection(index, item);
      const values = Object.fromEntries(rule.writes.map(t => [t.as, readTarget(index, t)]));
      const { changed, cache, saved } = ruleState(index, item, hashes, values, all, dependencies);
      const when = rule.when;
      const skipReason = missing && rule.kind === "derive" ? "optionalMissing"
        : when?.input && digest(inputs[when.input]) !== digest(when.equals) ? (when.otherwise === "clear" ? "conditionClear" : "conditionFalse")
        : cache === "hit" ? "cacheHit" : undefined;
      return { ...fields, cache, changed, skipReason,
        baseline: saved ? { projectHash: saved.projectHash, transactionId: saved.transactionId } : null,
        ...(explain && selected.includes(item) ? { rule, package: summary(item.binding), ...explainRule(index, item, options, targets) } : {}) };
    } catch (error) {
      if (!(error instanceof HookError)) throw error;
      return { ...fields, issue: { message: error.message, ...error.details } };
    }
  });
  return { directory: dirname(registryFile(index.root)), consumers, details, rules: selected.map(item => item.rule.id),
    edges: dependencies.filter(edge => paths.has(edge.reader)), last: ctx?.registry.last ?? null,
    complete: !issue && !details.some(d => "issue" in d), ...(issue ? { issue } : {}) };
}

export async function hookGraph(index: ProjectIndex, id?: string, options: ExplainOptions = {}) {
  return inspectRules(index, id, options, false);
}

export async function hookStatus(index: Pick<ProjectIndex, "root" | "config"> | ProjectIndex, id?: string, options: ExplainOptions = {}) {
  if (!id && !Object.keys(options).length) return hookList(index);
  if (!("configFiles" in index)) blocked("解释规则需要项目索引");
  const { details, rules, ...rest } = await inspectRules(index, id, options, true);
  return { ...rest, rules: details.filter(d => rules.includes(d.id)), upstream: details.filter(d => !rules.includes(d.id)) };
}

type Proposal = { target: HookTarget; prior: TargetValue; value: string; rules: string[] };
type Observation = {
  id: string;
  version: string;
  packageId: string;
  digest: string;
  inputs: Record<string, string>;
  targets: Record<string, string>;
  selectors: HookRead[];
  agreed: string[];
  state: Record<string, string>;
  reason: string;
  layer: number;
  edits: number;
  elapsedMs: number;
  projectionMs: number;
  computeMs: number;
  prepareMs: number;
  hashMs: number;
  cache: string;
  changed: string[];
  inputChanged: boolean;
  executed: boolean;
  outputChanged: boolean;
  skipReason?: string;
  inputBytes: number;
  inputRows: number;
  collections: Record<string, CollectionStats>;
  expandedTargets?: HookTarget[];
};
type Diagnostic = HookToolResult["diagnostics"][number] & { ruleId: string; source: "project" };
export type HookReport = {
  apiVersion: 1;
  event: HookTrigger;
  fingerprint: string;
  rules: Observation[];
  diagnostics: Diagnostic[];
  directPaths: string[];
  derived: { path: string; target: HookTarget; before: string; after: string; rules: string[] }[];
  scans: number;
  rescanMs: number;
  graphMs: number;
  loadMs: number;
  fileReadMs: number;
  fileHashMs: number;
  verifiedCount: number;
  skipped: { id: string; reason: string }[];
  complete: boolean;
  inactive: string[];
  summary?: { paths: number; slots: number; operations: number; files: {path: string; direct: boolean; slots: number; firstChangedLine: number}[] };
  packageInputs: Record<string, string>;
  elapsedMs: number;
};

function normalized(t: HookTarget, value: string, doc: ReturnType<typeof configFile>) {
  if (value.includes("\0")) blocked("输出不能含空字符", { target: t });
  if (t.ownership === "key") {
    if (/[\r\n]/u.test(value) && !/^"""(?:(?!""")[\s\S])*"""$/u.test(value)) blocked("属性输出不能注入额外的行", { target: t });
    if (/[:=\r\n]/u.test(t.key) || /[\[\]\r\n]/u.test(t.section)) blocked("属性选择器非法", { target: t });
    return value;
  }
  const eol = doc?.document.predominantLineEnding ?? "\n";
  const body = value.replace(/\r\n?|\n/gu, eol);
  if (t.ownership === "block") {
    if (body.split(eol).some((line) => [t.start, t.end].includes(line.trim()))) blocked("输出含块标记", { target: t });
    return body && !body.endsWith(eol) ? body + eol : body;
  }
  if (t.ownership === "line" && body.split(eol).length !== (t.endLine ?? t.line) - t.line + 1)
    blocked("行替换必须保持行数", { target: t });
  if (t.ownership === "file" && doc?.document.hasBom && !body.startsWith("\uFEFF")) return "\uFEFF" + body;
  return body;
}
function overlap(a: Proposal, b: Proposal) {
  if (pathKey(a.target.path) !== pathKey(b.target.path)) return false;
  if (a.target.ownership === "file" || b.target.ownership === "file") return true;
  const x = a.prior.range,
    y = b.prior.range;
  if (x && y) return x.startByte === y.startByte || (x.startByte < y.endByte && y.startByte < x.endByte);
  if (a.target.ownership === "key" && b.target.ownership === "key") {
    return lower(a.target.section) === lower(b.target.section) && lower(a.target.key) === lower(b.target.key);
  }
  return true;
}
function projection(index: ProjectIndex, item: InstalledRule) {
  const inputs: Record<string, unknown> = {},
    sources: Record<string, unknown> = {},
    hashes: Record<string, string> = {};
  const collections: Record<string, CollectionStats> = {};
  let missing = false, bytes = 0, rows = 0, hashMs = 0;
  for (const s of item.rule.reads) {
    const result = selectInput(index, s, item.data, collections);
    inputs[s.as] = result.value;
    sources[s.as] = { selector: s, ...result };
    // 工具可观察对象键序。位置变化也应使计划缓存失效，但不能因派生改变行号而误报业务输入漂移。
    const start = performance.now();
    const serialized = JSON.stringify(sources[s.as]);
    hashes[s.as] = sha256(serialized);
    hashMs += performance.now() - start;
    bytes += Buffer.byteLength(serialized);
    rows += Array.isArray(result.value) ? result.value.length : 1;
    missing ||= "missing" in result && result.missing === true;
  }
  return { inputs, sources, hashes, missing, bytes, rows, collections, hashMs };
}

function targetState(writes: HookTarget[], targets: Record<string, TargetValue>) {
  return sha256(JSON.stringify([writes, targets]));
}

function ruleState(index: ProjectIndex, item: InstalledRule, hashes: Record<string, string>,
  targets: Record<string, TargetValue>, rules: InstalledRule[], dependencies: ReturnType<typeof ordered>["dependencies"], full = false) {
  const { rule, binding } = item;
  const previous = Object.hasOwn(binding.cache, rule.id) ? binding.cache[rule.id] : undefined;
  const upstream = dependencies.filter(edge => edge.reader === rule.id).map(({ writer }) => {
    const source = rules.find(candidate => candidate.rule.id === writer);
    return [writer, source?.rule.writes.map(t => [targetId(t), readTarget(index, t).value])];
  });
  const scope = rule.reads.map(s => {
    if (s.mode === "effective") return configFile(index, s.path) ? resolveEffective(index, s.path).inheritanceOrder : null;
    if (s.mode !== "collection") return;
    return collectionFiles(index, s.path).map(file => s.effective || s.targetKind
      ? [file.path, resolveEffective(index, file.path).inheritanceOrder] : file.path);
  });
  const state: Record<string, string> = {
    ...hashes,
    $rule: digest([3, rule.apiVersion, binding.digest, index.config, process.platform, process.arch, process.env["SystemRoot"]]),
    $target: targetState(rule.writes, targets),
    $scope: sha256(JSON.stringify(scope)),
    $upstream: sha256(JSON.stringify(upstream)),
  };
  const changed = Object.keys(state).filter(k => previous?.[k] !== state[k]);
  const saved = binding.replay?.[rule.id];
  const cache = rule.compute.op !== "tool" ? "builtin" : !rule.compute.deterministic ? "notDeclared"
    : full ? "forced" : !previous ? "first" : changed.length ? "changed" : !saved ? "noResult" : "hit";
  return { state, changed, cache, previous, saved };
}

export async function deriveHooks(
  base: ProjectIndex,
  user: ProjectIndex,
  primary: readonly ChangeOperation[],
  staged: ReadonlyMap<string, Uint8Array | null>,
  ctx: HookContext,
  event: HookTrigger,
  signal?: AbortSignal,
  full = false,
) {
  const start = performance.now();
  const { layers, skipped, dependencies } = ordered(user, ctx.rules, event === "check", ctx.inactive ?? []);
  const report: HookReport = {
    graphMs: Math.round(performance.now() - start),
    loadMs: ctx.loadMs,
    fileReadMs: ctx.fileReadMs,
    fileHashMs: ctx.fileHashMs,
    inactive: (ctx.inactive ?? []).map(i => i.rule.id),
    skipped: [...skipped].map(([id, reason]) => ({ id, reason })),
    complete: skipped.size === 0,
    verifiedCount: 0,
    rescanMs: 0,
    packageInputs: ctx.packageInputs,
    apiVersion: 1,
    event,
    fingerprint: ctx.fingerprint,
    rules: [],
    diagnostics: [],
    directPaths: [...staged.keys()].sort(),
    derived: [],
    scans: 0,
    elapsedMs: 0,
  };
  const overlay = new Map(staged);
  const claims = new Map<string, Proposal>();
  const writers = new Map<string, number>();
  for (const item of ctx.rules)
    for (const t of item.rule.writes) {
      const id = targetId(t);
      writers.set(id, (writers.get(id) ?? 0) + 1);
    }
  const seenPaths = new Map<string, string>();
  let current = user;
  const initial = new Map<string, ProjectIndex>();
  if (primary.some((op) => op.kind === "inlineDirectoryTemplate") && ctx.rules.some((r) => r.rule.writes.length)) {
    for (const item of ctx.rules)
      if (item.rule.writes.some((t) => staged.has(t.path))) blocked("目录模板内联与受管目标交叠", { ruleId: item.rule.id });
  }
  for (const [layer, items] of layers.entries()) {
    const edits = new Map<string, Proposal[]>();
    for (const item of items) {
      const { rule, binding } = item;
      if (item.planCheck && report.derived.length === 0) continue;
      const started = performance.now();
      let observation: Observation | undefined;
      initial.set(rule.id, current);
      signal?.throwIfAborted();
      try {
        if (item.captureRule && current !== user && digest(expandHookTargets(current, item.captureRule).writes) !== digest(rule.writes))
          blocked("上游派生改变了捕获范围，请拆分同步或调整依赖", { ruleId: rule.id });
        const { inputs, sources, hashes, missing, bytes, rows, collections, hashMs } = projection(current, item);
        const hashStart = performance.now();
        const targets: Record<string, TargetValue> = {};
        const targetHashes: Record<string, string> = {};
        for (const t of rule.writes) {
          normalizeMutableProjectPath(t.path);
          if (seenPaths.has(pathKey(t.path)) && seenPaths.get(pathKey(t.path)) !== t.path)
            blocked("目标存在路径别名", { target: t });
          seenPaths.set(pathKey(t.path), t.path);
          targets[t.as] = readTarget(user, t);
          targetHashes[targetId(t)] = digest(targets[t.as]!.value);
        }
        const { previous, state, changed, cache, saved } = ruleState(current, item, hashes, targets, ctx.rules, dependencies, full);
        const obs: Observation = {
          collections,
          cache,
          changed,
          hashMs: Math.round(hashMs + performance.now() - hashStart),
          prepareMs: 0,
          ...(item.captureRule ? { expandedTargets: rule.writes } : {}),
          inputBytes: bytes,
          inputRows: rows,
          projectionMs: Math.round(performance.now() - started),
          computeMs: 0,
          executed: false,
          inputChanged: changed.some(key => Object.hasOwn(hashes, key)),
          outputChanged: false,
          id: rule.id,
          version: rule.version,
          packageId: binding.id,
          digest: binding.digest,
          inputs: hashes,
          targets: targetHashes,
          selectors: rule.reads,
          agreed: [],
          state,
          reason: previous ? changed.join(",") || "unchanged" : "first",
          layer,
          edits: 0,
          elapsedMs: 0,
        };
        observation = obs;
        report.rules.push(obs);
        const when = rule.when;
        const chosen = when?.input === undefined || digest(inputs[when.input]) === digest(when.equals);
        let result: HookToolResult;
        if (missing && rule.kind === "derive") {
          obs.reason = "optionalMissing";
          continue;
        }
        if (!chosen) {
          obs.reason = when?.otherwise === "clear" ? "conditionClear" : "conditionFalse";
          if (when?.otherwise === "report")
            report.diagnostics.push({
              source: "project",
              code: "RWMOD_HOOK_CONDITION",
              severity: "info",
              message: "条件不满足，保留目标",
              ruleId: rule.id,
            });
          if (when?.otherwise !== "clear") continue;
          if (rule.writes.some((t) => t.ownership !== "block")) blocked("条件清理只允许受管块");
          result = { edits: rule.writes.map((t) => ({ target: t.as, value: "" })), diagnostics: [] };
        } else if (cache === "hit" && saved && !item.planCheck) {
          // 只保留已与目标一致的槽，重放仍逐一经过所有权、冲突和重叠检查。
          result = {
            edits: rule.writes.filter(t => saved.agreed.includes(targetId(t))).map(t => ({ target: t.as, value: targets[t.as]!.value! })),
            diagnostics: saved.diagnostics,
          };
          obs.reason = "cacheHit";
        } else if (
          rule.kind === "derive" &&
          rule.compute.op !== "tool" &&
          event === "plan" &&
          previous &&
          when?.changedAny &&
          !rule.writes.some((t) => writers.get(targetId(t))! > 1) &&
          changed.length === 0
        ) {
          obs.reason = "unchanged";
          continue;
        } else {
          const computeStart = performance.now();
          obs.executed = true;
          if (obs.reason === "unchanged") obs.reason = "reconcile";
          try {
            result = await calculate(base.root, item, inputs, targets, sources, event !== "check" && !item.planCheck, obs, signal);
          } finally { obs.computeMs = Math.round(performance.now() - computeStart); }
          report.verifiedCount++;
        }
        for (const d of result.diagnostics) report.diagnostics.push({ ...d, ruleId: rule.id, source: "project" });
        for (const edit of result.edits) {
          const t = rule.writes.find((t) => t.as === edit.target);
          if (!t) blocked("未声明的输出槽：" + edit.target);
          const prior = targets[t.as]!;
          const key = targetId(t);
          const value = normalized(t, edit.value, configFile(user, t.path));
          const proposal = { target: t, prior, value, rules: [rule.id] };
          if (prior.value === null && t.missing === "skip") {
            obs.reason = "missingSkip";
            continue;
          }
          if (prior.value === null && t.missing !== "create") blocked("受管目标不存在", { target: t });
          // 新匹配的编号只能创建空缺键。已有值须在安装时复核，不能凭同值接管。
          const newCapture = item.captureRule && !Object.hasOwn(binding.owned, key);
          if (newCapture && prior.value !== null)
            blocked("新捕获目标已有内容，请复核并重新安装", { ruleId: rule.id, target: t });
          // 先检查每个登记方的基线，防止后安装的同值规则掩盖手改。
          if (value !== prior.value) {
            const old = readTarget(base, t);
            if (old.value !== prior.value || (!newCapture && binding.owned[key] !== digest(old.value))) {
              blocked("受管目标与用户编辑或最近登记的内容冲突", {
                target: t,
                expectedHash: binding.owned[key],
                actualHash: digest(prior.value),
                suggestedHash: digest(value),
              });
            }
          }
          obs.outputChanged ||= value !== prior.value;
          obs.agreed.push(key);
          const duplicate = claims.get(key);
          if (duplicate) {
            if (duplicate.value !== value)
              blocked("多个规则对同一目标要求不同的值", { target: t, rules: [...duplicate.rules, rule.id] });
            duplicate.rules.push(rule.id);
            continue;
          }
          for (const other of claims.values())
            if (overlap(proposal, other)) blocked("规则写入范围重叠", { target: t, other: other.target, rules: other.rules });
          claims.set(key, proposal);
          if (value === prior.value) continue;
          const rows = edits.get(t.path) ?? [];
          rows.push(proposal);
          edits.set(t.path, rows);
          obs.edits++;
          report.derived.push({
            path: t.path,
            target: t,
            before: digest(prior.value),
            after: digest(value),
            rules: proposal.rules,
          });
        }
        if (!obs.outputChanged && result.edits.length) obs.reason += ":noChange";

      } catch (error) {
        if (signal?.aborted) throw error;
        report.elapsedMs = Math.round(performance.now() - start);
        throw new HookError(
          error instanceof HookError ? error.code : "RWMOD_HOOK_FAILED",
          rule.id + "：" + (error instanceof Error ? error.message : String(error)),
          { status: "failed", ...(error instanceof HookError ? error.details : {}), ruleId: rule.id, elapsedMs: Math.round(performance.now() - started), report },
        );
      } finally {
        if (observation) {
          observation.elapsedMs = Math.round(performance.now() - started);
          if (!observation.executed) observation.skipReason = observation.reason.split(":")[0]!;
        }
      }
    }
    if (!edits.size) continue;
    for (const [path, rows] of edits) {
      const doc = configFile(current, path)?.document;
      const changes: TextEdit[] = [];
      for (const { target: t, value } of rows) {
        if (t.ownership === "file") {
          overlay.set(path, Buffer.from(value));
          continue;
        }
        if (!doc) blocked("局部写入需要已有配置文件", { path });
        if (t.ownership === "key") {
          const change = setPropertyEdit(
            doc,
            {
              section: t.section,
              key: t.key,
              occurrence: t.occurrence ?? 1,
              ...(t.sectionOccurrence ? { sectionOccurrence: t.sectionOccurrence } : {}),
            },
            value,
          );
          changes.push(change);
        } else changes.push({ range: readTarget(current, t).range!, newText: value });
      }
      if (doc && changes.length) overlay.set(path, applyTextEdits(doc.source, changes));
    }
    const rescanStart = performance.now();
    current = await scanProject(base.configPath, { baseline: current, overlay, ...(signal ? { signal } : {}) });
    report.rescanMs += Math.round(performance.now() - rescanStart);
    report.scans++;
  }
  report.elapsedMs = Math.round(performance.now() - start);
  if (report.scans) ordered(current, ctx.rules, event === "check", ctx.inactive ?? []);
  if (report.diagnostics.some((d) => d.severity === "error")) blocked("项目规则检查未通过", { report });
  for (const { target, value } of claims.values())
    if (readTarget(current, target).value !== value) blocked("派生后目标内容不一致", { target });
  for (const obs of report.rules) {
    const item = ctx.rules.find((r) => r.rule.id === obs.id)!;
    if (!report.scans) continue;
    if (item.captureRule && digest(expandHookTargets(current, item.captureRule).writes) !== digest(item.rule.writes))
      blocked("派生后捕获范围发生变化", { ruleId: obs.id });
    const final = projection(current, item);
    if (digest(final.hashes) !== digest(obs.inputs)) {
      const stable = (sources: Record<string, unknown>) => item.rule.reads.map(s =>
        JSON.stringify(sources[s.as], (k, v) => (s.mode !== "data" && (k === "line" || k === "range") ? undefined : v)));
      if (digest(stable(final.sources)) !== digest(stable(projection(initial.get(obs.id)!, item).sources)))
        blocked("后续规则改变了先前读取的输入，请检查依赖关系", { ruleId: obs.id });
    }
    // 可观察位置变化时保留原始摘要，下一次计划须重新执行。
    if (item.rule.compute.op !== "tool")
      obs.state["$target"] = targetState(item.rule.writes, Object.fromEntries(item.rule.writes.map(t => [t.as, readTarget(current, t)])));
  }
  const operations = [...primary];
  for (const path of new Set(report.derived.map((e) => e.path))) {
    const original = configFile(base, path);
    const replacement = primary.findIndex((op) => op.kind === "replaceConfigFile" && op.path === path);
    const rows = report.derived.filter((e) => e.path === path);
    const related = primary.filter((op) => "path" in op && op.path === path);
    if (
      staged.has(path) &&
      (!related.length ||
        related.some((op) => !["replaceConfigFile", "setProperty", "removeProperty", "createSection", "appendListItem", "removeListItem"].includes(op.kind)))
    )
      blocked("不支持与重命名或结构操作共同派生", { path });
    if (replacement >= 0 || rows.some((e) => e.target.ownership !== "key")) {
      const op: ChangeOperation = {
        kind: "replaceConfigFile",
        path,
        expectedHash: original?.contentHash ?? null,
        content: text(overlay.get(path)!),
      };
      if (replacement >= 0) {
        if (related.length !== 1) blocked("整文件操作与局部编辑交叠", { path });
        operations[replacement] = op;
      } else operations.push(op);
    } else
      for (const { target: t } of rows) {
        if (t.ownership !== "key") continue;
        operations.push({
          kind: "setProperty",
          path,
          section: t.section,
          key: t.key,
          value: claims.get(targetId(t))!.value,
          occurrence: t.occurrence ?? 1,
          ...(t.sectionOccurrence ? { sectionOccurrence: t.sectionOccurrence } : {}),
        });
      }
  }
  report.elapsedMs = Math.round(performance.now() - start);
  const files = [...new Set(report.derived.map(d => d.path))].map(path => {
    const prior = configFile(user, path)?.document;
    const before = prior ? text(prior.source).split(/\r\n|\r|\n/u) : [];
    const after = text(overlay.get(path)!).split(/\r\n|\r|\n/u);
    let line = 0;
    while (line < before.length && before[line] === after[line]) line++;
    return { path, direct: staged.has(path), slots: report.derived.filter(d => d.path === path).length, firstChangedLine: line + 1 };
  });
  report.summary = { paths: overlay.size, slots: report.derived.length, operations: operations.length, files };
  return { operations, report, candidate: current, overlay };
}

function sign(ctx: HookContext, plan: ChangePlan, report: HookReport) {
  const metadata = { ...plan.metadata, hooks: report };
  return attest(ctx.registry, { ...plan, metadata, planHash: "" });
}

export function sealHooks(ctx: HookContext, plan: ChangePlan, report: HookReport) {
  return json({ ...report, signature: sign(ctx, plan, report) });
}

export async function verifyHooks(index: ProjectIndex, plan: ChangePlan) {
  const raw = plan.metadata["hooks"];
  if (raw === undefined) {
    if ((await loadHooks(index, "plan"))?.rules.length) blocked("项目已启用规则，请重新生成包含规则证据的计划");
    return;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) blocked("钩子证据格式无效");
  const { signature, ...rest } = raw;
  if (rest["event"] === "check") blocked("只读检查不能用于应用，请使用同步预演");
  const report = rest as unknown as HookReport;
  const ctx = await loadHooks(index, report.event);
  if (!ctx || sign(ctx, plan, report) !== signature) {
    blocked("钩子证据或授权已变化，请重新生成计划");
  }
  if (ctx.fingerprint !== report.fingerprint) {
    const changedPackages = [...new Set([...Object.keys(report.packageInputs ?? {}), ...Object.keys(ctx.packageInputs)])]
      .filter(id => report.packageInputs?.[id] !== ctx.packageInputs[id]);
    const changedInputs = [];
    for (const { rule, data } of ctx.rules) {
      const previous = report.rules.find(obs => obs.id === rule.id);
      for (const selector of rule.reads) {
        if (selector.mode !== "data" || !previous) continue;
        if (previous.inputs[selector.as] !== sha256(JSON.stringify({ selector, value: data.get(selector.path) })))
          changedInputs.push({ ruleId: rule.id, input: selector.as, path: selector.path });
      }
    }
    blocked("规则、受管目标或业务数据已变化，请重新生成计划", { changedPackages, changedInputs });
  }
  return { ctx, report };
}

export async function hookVerification(index: ProjectIndex, plan: ChangePlan) {
  if (plan.baseProjectHash !== index.projectHash) blocked("候选验证需要当前项目基线的计划");
  const verified = await verifyHooks(index, plan);
  const scenarios = new Map<string, { rules: Set<string>; assertions: Set<string> }>();
  for (const { rule } of verified?.ctx.rules ?? []) {
    if (!verified?.report.rules.some(obs => obs.id === rule.id && !["conditionFalse", "optionalMissing"].includes(obs.reason))) continue;
    for (const scenario of rule.scenarios ?? []) {
      const path = normalizeRelativePath(scenario.path);
      const row = scenarios.get(path) ?? { rules: new Set<string>(), assertions: new Set<string>() };
      row.rules.add(rule.id);
      for (const assertion of scenario.assertions) row.assertions.add(assertion);
      scenarios.set(path, row);
    }
  }
  return {
    directPaths: verified?.report.directPaths ?? [],
    derivedPaths: [...new Set(verified?.report.derived.map(d => d.path))],
    scenarios: [...scenarios].map(([path, row]) => ({ path, rules: [...row.rules], assertions: [...row.assertions] })),
  };
}

export async function publishHookResults(index: ProjectIndex, ctx: HookContext, report: HookReport, transactionId?: string) {
  if (!transactionId && !ctx.rules.some(({ rule }) => rule.compute.op === "tool" && rule.compute.deterministic)) return;
  const prior = transactionId ? "" : digest(ctx.registry);
  for (const obs of report.rules) {
    const { rule, binding } = ctx.rules.find((i) => i.rule.id === obs.id)!;
    if (rule.compute.op === "tool" && rule.compute.deterministic) {
      if (obs.outputChanged || (!obs.executed && obs.cache !== "hit")) {
        delete binding.replay?.[obs.id];
      } else if (obs.executed || transactionId) {
        (binding.replay ??= {})[obs.id] = {
          projectHash: index.projectHash,
          transactionId: transactionId ?? null,
          agreed: obs.agreed,
          diagnostics: report.diagnostics.filter(d => d.ruleId === obs.id).map(({ ruleId: _, source: __, ...d }) => d),
        };
      }
    } else if (!transactionId) continue;
    binding.cache[obs.id] = obs.state;
    if (!transactionId) continue;
    for (const t of rule.writes) {
      if (obs.agreed.includes(targetId(t))) rememberTarget(binding, targetId(t), digest(readTarget(index, t).value));
    }
  }
  if (!transactionId) return saveUnchangedCache(index, ctx.registry, prior);
  ctx.registry.last = {
    projectHash: index.projectHash,
    transactionId,
    restored: false,
    inputs: ctx.inputs,
    checked: report.rules.map((r) => r.id),
  };
  await saveRegistry(index, ctx.registry);
}

export async function publishHooks(index: ProjectIndex, plan: ChangePlan, transactionId: string) {
  const verified = await verifyHooks(index, plan);
  if (verified) await publishHookResults(index, verified.ctx, verified.report, transactionId);
}
