import { readdir } from "node:fs/promises";
import {
  inspectChangePlanSnapshots, inspectEffectiveChanges, loadSimulatorScenarioFile, pathKey,
  resolveWritableInsideRoot, scanProject, SimulatorScenarioError, type ProjectIndex,
} from "@rwmod/core";
import { ChangePlanSchema, type SimulatorScenario, type SimulatorScenarioStep } from "@rwmod/schema";
import { readJson, resolveProjectArtifact } from "./io.js";
import { latestScenarioRuns, mapWithConcurrency, scenarioId } from "./simulator-runs.js";

async function scenarioPaths(root: string, directory: string): Promise<string[]> {
  const base = await resolveWritableInsideRoot(root, directory);
  const entries = await readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const paths: string[] = [];
  for (const entry of entries) {
    const path = directory + "/" + entry.name;
    if (entry.isDirectory()) paths.push(...await scenarioPaths(root, path));
    else if (entry.isFile() && /\.rwsim\.json$/iu.test(path)) paths.push(path);
  }
  return paths;
}

const key = (name: string) => name.normalize("NFC").toLowerCase();

function affected(before: ProjectIndex, after: ProjectIndex, direct: string[]) {
  const changed = inspectEffectiveChanges(before, after, {}).filter(c => c.kind !== "shadowed");
  const paths = new Set(direct.map(pathKey));
  const fields = new Set(changed.map(c => [pathKey(c.path), c.section, c.key].join("\0")));
  const units = new Map<string, string>();
  const tags = new Set<string>();
  const ownerTags = new Set<string>();
  const resources = new Set<string>();
  const gaps = new Set<string>();
  let dynamic = false;
  const assets = [...before.assets, ...after.assets].filter(a => paths.has(pathKey(a.path)));
  const textOnly = !assets.length && changed.length > 0 && changed.every(c =>
    /^(?:display(?:description|text|name)|description|text)(?:_|$)/iu.test(c.key));
  const effects = changed.some(c => /^effect_/iu.test(c.section));
  for (const c of changed) {
    paths.add(pathKey(c.path));
    const resource = /^(?:global)?resource_(.+)$/iu.exec(c.section)?.[1];
    if (resource) resources.add(key(resource));
  }
  for (const index of [before, after]) {
    for (const ref of index.references) {
      if (ref.effective === false) continue;
      const consumer = pathKey(ref.consumerPath ?? ref.path);
      if (ref.kind === "assetUse" && !ref.external && paths.has(pathKey(ref.target))) paths.add(consumer);
      if (!fields.has([consumer, ref.section, ref.propertyKey].join("\0"))) continue;
      if (ref.kind === "tagUse") tags.add(key(ref.target));
      if (ref.kind === "resourceUse") resources.add(key(ref.target));
      if (ref.kind === "unitRef" && !ref.externalNamespace) {
        units.set(key(ref.target), "变化字段引用单位");
        if (!ref.resolvedSymbolIds.length || ref.indirect) dynamic = true;
      }
    }
  }
  const owners = new Set(paths);
  for (const index of [before, after]) {
    for (const ref of index.references) {
      if (ref.effective === false) continue;
      const consumer = pathKey(ref.consumerPath ?? ref.path);
      if ((ref.kind === "resourceUse" && resources.has(key(ref.target))) || (ref.kind === "tagUse" && tags.has(key(ref.target))))
        paths.add(consumer);
      if (ref.kind === "tagUse" && key(ref.propertyKey ?? "") === "tags" && owners.has(consumer)) ownerTags.add(key(ref.target));
    }
    for (const symbol of index.symbols) {
      if (symbol.kind !== "unit" || !paths.has(pathKey(symbol.path))) continue;
      const reason = owners.has(pathKey(symbol.path)) ? "直接或继承影响" : "资源或标签关联";
      units.set(key(symbol.name), reason);
      const aliases = symbol.metadata["altNames"];
      if (Array.isArray(aliases)) for (const alias of aliases) if (typeof alias === "string") units.set(key(alias), reason);
    }
  }
  if (textOnly) gaps.add("描述变更需复核界面文本，逻辑断言不能证明显示正确");
  if (effects || assets.length) gaps.add("素材或特效需复核真实渲染，逻辑断言不能证明画面正确");
  if (dynamic) gaps.add("单位目标动态或未解析");
  const widen = direct.length > 0 && (!units.size || dynamic);
  if (widen) gaps.add("无法限定受影响单位，扩大到全部有效场景");
  return { paths, units, tags, ownerTags, resources, textOnly, effects, gaps, widen };
}

function match(scene: SimulatorScenario, impact: ReturnType<typeof affected>) {
  const reasons = new Set<string>();
  const gaps = new Set<string>();
  const declaration = scene.coverage;
  for (const path of declaration?.paths ?? []) if (impact.paths.has(pathKey(path))) reasons.add("声明路径 " + path);
  for (const unit of declaration?.units ?? []) if (impact.units.has(key(unit))) reasons.add("声明单位 " + unit);
  for (const tag of declaration?.tags ?? []) if (impact.tags.has(key(tag)) || impact.ownerTags.has(key(tag))) reasons.add("声明标签 " + tag);
  for (const resource of declaration?.resources ?? []) if (impact.resources.has(key(resource))) reasons.add("声明资源 " + resource);
  function runtimeIds(value: unknown, field = ""): boolean {
    if (Array.isArray(value)) return value.some(item => runtimeIds(item, field));
    if (["unitId", "unitIds", "targetUnitId", "sourceUnit", "targetUnit", "unit"].includes(field)) {
      if (typeof value === "string") return true;
      if (value && typeof value === "object") return "variable" in value
        || ("alias" in value && Object.hasOwn(scene.aliases, String(value.alias)));
    }
    return !!value && typeof value === "object" && !("kind" in value && value.kind === "literal")
      && Object.entries(value).some(([k, v]) => runtimeIds(v, k));
  }
  if (runtimeIds(scene.steps)) gaps.add("运行时单位 ID 无法静态确定单位类型");
  function visit(steps: readonly SimulatorScenarioStep[]) {
    for (const step of steps) {
      if (step.type === "if") { visit(step.then); visit(step.else ?? []); }
      if ("steps" in step) visit(step.steps);
      const unit = step.type === "spawn" ? step.unitType : step.type === "bindUnit" ? step.selector.unitType : undefined;
      if (unit && impact.units.has(key(unit))) reasons.add(impact.units.get(key(unit)) + " " + unit);
      if (step.type === "bindUnit") {
        for (const tag of step.selector.tags ?? []) {
          if (impact.tags.has(key(tag))) reasons.add("绑定标签 " + tag);
          else if (!unit && !impact.textOnly && !impact.effects && impact.ownerTags.has(key(tag))) reasons.add("可能按标签绑定 " + tag);
        }
        if (!unit && !step.selector.tags?.length) gaps.add("单位依赖运行时槽位或队伍");
      }
      if (step.type === "mutation") {
        const op = step.mutation;
        if (op.kind === "executePositionAction" && op.targetKind === "build" && op.target && impact.units.has(key(op.target)))
          reasons.add("建造单位 " + op.target);
        if ("resourceName" in op && impact.resources.has(key(op.resourceName))) reasons.add("读取或修改资源 " + op.resourceName);
        if ("tag" in op && impact.tags.has(key(op.tag))) reasons.add("修改标签 " + op.tag);
      }
      if (step.type === "query" && step.query.kind === "effects" && impact.effects) reasons.add("观测特效");
    }
  }
  visit(scene.steps);
  if (impact.widen || (impact.paths.size && !impact.textOnly && gaps.size)) reasons.add("动态目标保守扩选");
  return { reasons, gaps };
}

export async function recommendSimulatorRuns(project: string, planPath: string, all = false, limit = 20, offset = 0) {
  const index = await scanProject(project);
  const plan = ChangePlanSchema.parse(await readJson(await resolveProjectArtifact(index.root, planPath, ".rwmod/plans", /\.json$/iu)));
  const { before, after } = await inspectChangePlanSnapshots(index, plan);
  const preflight = plan.metadata["preflight"];
  const direct = preflight && typeof preflight === "object" && !Array.isArray(preflight) ? preflight["changedPaths"] : null;
  if (!Array.isArray(direct) || !direct.every((path): path is string => typeof path === "string")) throw new Error("计划缺少预检变更路径");
  const impact = affected(before, after, direct);
  const projectId = index.config.projectId;
  const history = await latestScenarioRuns(index.root, projectId, undefined, false, true);
  const prior = new Map(history.runs.map(run => [run.scenarioId, run]));
  const paths = new Set([
    ...await scenarioPaths(index.root, "tests/simulator"),
    ...await scenarioPaths(index.root, ".rwmod/simulator/scenarios"),
  ]);
  const invalid = history.runs.filter(run => !paths.has(run.scenario)).map(run =>
    ({ path: run.scenario, code: "scenario_missing", runId: run.runId as string | null }));
  const rows = await mapWithConcurrency([...paths].sort(), 6, async path => {
    const id = scenarioId(projectId, path);
    const run = prior.get(id);
    let current;
    try { current = await loadSimulatorScenarioFile(index.root, path); }
    catch (error) {
      invalid.push({ path, code: error instanceof SimulatorScenarioError ? error.code : "scenario_unreadable", runId: run?.runId ?? null });
      return;
    }
    const scene = current.scenario;
    const { reasons, gaps } = match(scene, impact);
    const scenarioState = !run ? "new" : !run.scenarioHash ? "unverified" : run.scenarioHash === current.hash ? "unchanged" : "changed";
    if (scenarioState === "changed" && reasons.size) reasons.add("场景或片段已变化");
    if (all && !reasons.size) reasons.add("手动全量");
    return {
      path, scenarioId: id, group: scene.group, supersedes: scene.supersedes, reasons: [...reasons], gaps: [...gaps], scenarioState,
      previous: run ? { runId: run.runId, outcome: run.outcome, pinned: run.pinned, engineBuildHash: run.engineBuildHash,
        toolkitBuildHash: run.toolkitBuildHash, projectHash: run.projectHash } : null,
    };
  });
  const valid = rows.filter(row => row !== undefined);
  const successors = new Map<string, typeof valid>();
  for (const row of valid) {
    for (const oldId of row.supersedes ?? []) {
      const rows = successors.get(oldId) ?? [];
      rows.push(row);
      successors.set(oldId, rows);
    }
  }
  const queue = valid.filter(row => row.reasons.length > 0);
  const visited = new Set(queue.map(row => row.scenarioId));
  for (const old of queue) {
    for (const row of successors.get(old.scenarioId) ?? []) {
      if (row === old) continue;
      row.reasons.push("替代已命中的场景 " + old.path);
      old.gaps.push("已有替代场景 " + row.path);
      if (visited.has(row.scenarioId)) continue;
      visited.add(row.scenarioId);
      queue.push(row);
    }
  }
  const recommendations = valid.filter(row => row.reasons.length > 0);
  return {
    planHash: plan.planHash, beforeProjectHash: before.projectHash, afterProjectHash: after.projectHash,
    direct, affectedPaths: impact.paths.size, affectedUnits: impact.units.size, textOnly: impact.textOnly,
    gaps: [...impact.gaps], valid: valid.length, recommended: recommendations.length, offset, limit,
    recommendations: recommendations.slice(offset, offset + limit), invalidCount: invalid.length,
    invalid: invalid.sort((a, b) => a.path.localeCompare(b.path, "en")).slice(offset, offset + limit), historyIssues: history.issueCount,
  };
}
