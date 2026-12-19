import { matchesGlob } from "node:path";
import { applyTextEdits, setPropertyEdit, type TextEdit } from "@rwmod/parser";
import { sha256 } from "@rwmod/schema";
import type { ChangeOperation, ChangePlan, HookTarget, HookRead, HookToolResult, JsonValue } from "@rwmod/schema";
import { resolveEffective } from "./effective.js";
import { scanProject } from "./scan.js";
import { pathKey, normalizeMutableProjectPath } from "./paths.js";
import { calculate } from "./hook-compute.js";
import { collectionMatcher, collectionFiles, fileReferences, blocked, configFile, HookError, lower, readTarget, selectInput, text, type TargetValue } from "./hook-selectors.js";
import {
  attest,
  digest,
  json,
  loadHooks,
  saveRegistry,
  rememberTarget,
  targetId,
  type HookContext,
  type HookTrigger,
  type InstalledRule,
} from "./hook-registry.js";
import type { ProjectIndex } from "./types.js";

type Input = Extract<HookRead, { mode: "effective" | "collection" }>;

function effectiveDependencies(index: ProjectIndex, s: Input) {
  const paths = new Set<string>(), keys = new Set<string>(), symbols = new Set<string>();
  const copiedSections = new Map<string, Set<string>>();
  const matches = s.mode === "collection" ? collectionMatcher(s)
    : (section: string, key: string) => lower(section) === lower(s.section) && lower(key) === lower(s.key);
  const files = s.mode === "collection" ? collectionFiles(index, s.path) : [configFile(index, s.path)];
  let dynamic = false;
  for (const file of files) {
    if (!file) continue;
    const result = resolveEffective(index, file.path);
    for (const path of result.inheritanceOrder) {
      const key = pathKey(path);
      if (paths.has(key)) continue;
      paths.add(key);
      // 新文件也可能补齐原本缺失的父模板。
      for (const ref of fileReferences(index, path))
        if (ref.kind === "fileInherits" && !ref.external && !ref.resolvedSymbolIds.length) {
          if (ref.indirect || ref.target.includes("${")) dynamic = true;
          else paths.add(pathKey(ref.target));
        }
    }
    if (s.mode === "collection" && s.targetKind) {
      for (const ref of fileReferences(index, file.path)) {
        if (ref.targetKind !== s.targetKind || !matches(ref.section ?? "", ref.propertyKey ?? "")) continue;
        paths.add(pathKey(ref.path));
        for (const id of ref.resolvedSymbolIds) symbols.add(id);
        if (!ref.resolvedSymbolIds.length && !ref.external) dynamic = true;
      }
    }
    for (const p of result.properties) {
      if (p.key === "@copyFromSection") {
        for (const parent of p.value.split(",")) {
          const key = lower(parent.trim());
          const consumers = copiedSections.get(key) ?? new Set<string>();
          consumers.add(p.section);
          copiedSections.set(key, consumers);
        }
      }
      if (!matches(p.section, p.key)) continue;
      keys.add(lower(p.sourceSection + "\0" + p.sourceKey));
      for (const expr of p.rawValue.matchAll(/\$\{([^}]*)\}/gu)) {
        for (const [name] of expr[1]!.matchAll(/[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)?/gu)) {
          const [section, key] = name.split(".");
          keys.add(lower(key ? (section === "section" ? p.section : section) + "\0" + key : name));
        }
      }
    }
  }
  const references = new Set<string>();
  if (symbols.size) for (const symbol of index.symbols) if (symbols.has(symbol.symbolId)) references.add(pathKey(symbol.path));
  function matchesKey(section: string, key: string, seen = new Set<string>()): boolean {
    if (matches(section, key) || keys.has(lower(section + "\0" + key))) return true;
    const source = lower(section);
    if (seen.has(source)) return false;
    seen.add(source);
    for (const consumer of copiedSections.get(source) ?? []) if (matchesKey(consumer, key, seen)) return true;
    return false;
  }
  return (t: HookTarget) => {
    if (dynamic) return true;
    const path = pathKey(t.path);
    if (references.has(path)) return true;
    if (!paths.has(path)) {
      if (path === "all-units.template") return files.length > 0;
      if (path.endsWith("/all-units.template")) return files.some(f => f && pathKey(f.path).startsWith(path.slice(0, path.lastIndexOf("/") + 1)));
      return s.mode === "effective" && path === pathKey(s.path);
    }
    if (t.ownership !== "key" || /^(?:@copyFromSection|copyFrom|@copyFrom_skipThisSection|dont_load)$/iu.test(t.key)) return true;
    const variable = /^@(?:global|define)\s+(.+)$/iu.exec(t.key)?.[1];
    return matchesKey(t.section, t.key) || (!!variable && keys.has(lower(variable)));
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

function ordered(index: ProjectIndex, rules: InstalledRule[], check: boolean, inactive: InstalledRule[]) {
  const graph = new Map<string, Set<string>>();
  const edges = new Map<string, { read: string; write: string; path: string }>();
  const readers = new Map<HookRead, (t: HookTarget) => boolean>();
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
        if (!readers.has(s)) readers.set(s, s.mode === "effective" || (s.mode === "collection" && (s.effective || s.targetKind))
          ? effectiveDependencies(index, s) : t => depends(index, s, t));
        const target = other.writes.find(readers.get(s)!);
        if (!target) continue;
        deps.add(other.id);
        edges.set(rule.id + "\0" + other.id, { read: s.as, write: target.as, path: target.path });
        break;
      }
    }
    graph.set(rule.id, deps);
  }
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
        reader: cycle[i], writer: dep, ...edges.get(cycle[i] + "\0" + dep),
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
  for (const r of [...rules].sort((a, b) => a.rule.id.localeCompare(b.rule.id, "en"))) {
    if (skipped.has(r.rule.id)) continue;
    (layers[visit(r.rule.id)] ??= []).push(r);
  }
  return { layers, skipped };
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
  inputChanged: boolean;
  executed: boolean;
  outputChanged: boolean;
  skipReason?: string;
  inputBytes: number;
  inputRows: number;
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
  let missing = false, bytes = 0, rows = 0;
  for (const s of item.rule.reads) {
    const result = selectInput(index, s, item.data);
    inputs[s.as] = result.value;
    sources[s.as] = { selector: s, ...result };
    // 工具可观察对象键序。位置变化也应使计划缓存失效，但不能因派生改变行号而误报业务输入漂移。
    const serialized = JSON.stringify(sources[s.as]);
    hashes[s.as] = sha256(serialized);
    bytes += Buffer.byteLength(serialized);
    rows += Array.isArray(result.value) ? result.value.length : 1;
    missing ||= "missing" in result && result.missing === true;
  }
  return { inputs, sources, hashes, missing, bytes, rows };
}
export async function deriveHooks(
  base: ProjectIndex,
  user: ProjectIndex,
  primary: readonly ChangeOperation[],
  staged: ReadonlyMap<string, Uint8Array | null>,
  ctx: HookContext,
  event: HookTrigger,
  signal?: AbortSignal,
) {
  const start = performance.now();
  const { layers, skipped } = ordered(user, ctx.rules, event === "check", ctx.inactive ?? []);
  const report: HookReport = {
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
        const { inputs, sources, hashes, missing, bytes, rows } = projection(current, item);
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
        const previous = binding.cache[rule.id];
        const state: Record<string, string> = { ...hashes, $rule: digest([2, binding.digest]), $target: digest(targets) };
        const changed = Object.keys(state).filter((k) => previous?.[k] !== state[k]);
        const obs: Observation = {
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
          obs.reason = "conditionFalse";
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
        } else if (
          rule.kind === "derive" &&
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
            result = await calculate(base.root, item, inputs, targets, sources, event !== "check" && !item.planCheck, signal);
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
          // 先检查每个登记方的基线，防止后安装的同值规则掩盖手改。
          if (value !== prior.value) {
            const old = readTarget(base, t);
            if (old.value !== prior.value || binding.owned[key] !== digest(old.value)) {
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
          if (!observation.executed) observation.skipReason = observation.reason;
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
  if (report.diagnostics.some((d) => d.severity === "error")) blocked("项目规则检查未通过", { report });
  for (const { target, value } of claims.values())
    if (readTarget(current, target).value !== value) blocked("派生后目标内容不一致", { target });
  for (const obs of report.rules) {
    const item = ctx.rules.find((r) => r.rule.id === obs.id)!;
    if (!report.scans) continue;
    const final = projection(current, item);
    if (digest(final.hashes) !== digest(obs.inputs)) {
      const stable = (sources: Record<string, unknown>) => item.rule.reads.map(s =>
        JSON.stringify(sources[s.as], (k, v) => (s.mode !== "data" && (k === "line" || k === "range") ? undefined : v)));
      if (digest(stable(final.sources)) !== digest(stable(projection(initial.get(obs.id)!, item).sources)))
        blocked("后续规则改变了先前读取的输入，请检查依赖关系", { ruleId: obs.id });
    }
    // 可观察位置变化时保留原始摘要，下一次计划须重新执行。
    if (item.rule.compute.op !== "tool")
      obs.state["$target"] = digest(Object.fromEntries(item.rule.writes.map(t => [t.as, readTarget(current, t)])));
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
        related.some((op) => !["replaceConfigFile", "setProperty", "removeProperty", "createSection"].includes(op.kind)))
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

export async function publishHooks(index: ProjectIndex, plan: ChangePlan, transactionId: string) {
  const verified = await verifyHooks(index, plan);
  if (!verified) return;
  const { ctx, report } = verified;
  for (const obs of report.rules) {
    const { rule, binding } = ctx.rules.find((i) => i.rule.id === obs.id)!;
    binding.cache[obs.id] = obs.state;
    for (const t of rule.writes) {
      if (obs.agreed.includes(targetId(t))) rememberTarget(binding, targetId(t), digest(readTarget(index, t).value));
    }
  }
  ctx.registry.last = {
    projectHash: index.projectHash,
    transactionId,
    restored: false,
    inputs: ctx.inputs,
    checked: report.rules.map((r) => r.id),
  };
  await saveRegistry(index, ctx.registry);
}
