import { readdir } from "node:fs/promises";
import { latestScenarioRuns } from "./simulator-runs.js";
import { isAbsolute, relative, resolve } from "node:path";
import {
  applyChangePlan,
  compileConfigCandidates, compileRecipe,
  computeChangePlanHash,
  resolveWritableInsideRoot,
  ChangeApplyError,
  recoverHistoryTransaction,
  assertVisualAgentActive,
  listHistory,
  inspectChangePlanSnapshots,
  inspectEffectiveChanges,
  loadProjectConfig,
  packProject,
  pathKey,
  prepareChangePlan,
  restoreHistoryTransaction,
  runWithVisualActivity,
  runProjectProbe,
  scanProject,
  summarizeChangeDiagnostics,
  type ProjectIndex,
} from "@rwmod/core";
import {
  ChangeOperationSchema,
  ChangePlanSchema,
  DiagnosticSchema,
  JsonValueSchema,
  Sha256Schema,
  type JsonValue,
  type ChangePlan,
} from "@rwmod/schema";
import {
  CliUsageError,
  assertNoUnknownOptions,
  integerOption,
  option,
  optionValues,
  requiredOption,
  type ParsedArguments,
} from "./args.js";
import { readJson, readRecipeMapping, resolveProjectArtifact, writeCanonicalJson } from "./io.js";

function projectLocation(arguments_: ParsedArguments): string {
  return resolve(option(arguments_, "project") ?? process.cwd());
}

function object(input: unknown, label: string): Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CliUsageError(`${label} 必须是 JSON 对象`);
  }
  return input as Readonly<Record<string, unknown>>;
}

function mutationSummary<T extends { readonly diagnostics: readonly { readonly severity: string }[] }>(
  result: T,
): Omit<T, "diagnostics"> & { readonly diagnosticCount: number; readonly errorCount: number } {
  const { diagnostics, ...summary } = result;
  return {
    ...summary,
    diagnosticCount: diagnostics.length,
    errorCount: diagnostics.filter((diagnostic) => diagnostic.severity === "error").length,
  };
}

function countSources(rows: ChangePlan["baselineDiagnostics"]) {
  return new Set(rows.map(d => JSON.stringify([d.path, d.range?.startByte, d.range?.endByte, d.code, d.severity]))).size;
}

function planSummary(plan: ChangePlan, outputPath: string | undefined, paths = false) {
  const preflight = object(plan.metadata["preflight"], "变更计划预检");
  return {
    ...(outputPath ? { outputPath } : {}),
    ...(plan.metadata["hooks"] ? { hooks: plan.metadata["hooks"] } : {}),
    projectId: plan.projectId,
    planHash: plan.planHash,
    baseProjectHash: plan.baseProjectHash,
    candidateProjectHash: preflight["projectHash"],
    ...(paths ? {
      changedPaths: preflight["changedPaths"],
      baselineDiagnosticSourceCount: countSources(plan.baselineDiagnostics),
      newDiagnosticSourceCount: countSources(DiagnosticSchema.array().parse(preflight["diagnostics"] ?? []))
    } : {}),
    operationCount: plan.operations.length,
    changedFileCount: Array.isArray(preflight["changedPaths"]) ? preflight["changedPaths"].length : 0,
    stagingMetrics: preflight["stagingMetrics"],
    diagnosticCount: preflight["diagnosticCount"],
    diagnosticsBySeverity: preflight["diagnosticsBySeverity"],
    engineFatalCount: preflight["engineFatalCount"],
    newDiagnosticCount: preflight["newDiagnosticCount"],
    resolvedDiagnosticCount: preflight["resolvedDiagnosticCount"],
    newDiagnosticsBySeverity: preflight["newDiagnosticsBySeverity"],
    resolvedDiagnosticsBySeverity: preflight["resolvedDiagnosticsBySeverity"],
  };
}

function planPreviewSummary(plan: ChangePlan) {
  const preflight = object(plan.metadata["preflight"], "变更计划预检");
  const bySeverity = { error: 0, warning: 0, info: 0 };
  for (const diagnostic of plan.baselineDiagnostics) {
    bySeverity[diagnostic.severity] += 1;
  }
  const { preflight: _omitPreflight, ...restMetadata } = plan.metadata;
  return {
    previewOnly: true,
    planId: plan.planId,
    projectId: plan.projectId,
    planHash: plan.planHash,
    baseProjectHash: plan.baseProjectHash,
    createdAt: plan.createdAt,
    intent: plan.intent,
    operationCount: plan.operations.length,
    operations: plan.operations,
    baselineDiagnosticCount: plan.baselineDiagnostics.length,
    baselineDiagnosticsBySeverity: bySeverity,
    preflight,
    ...(Object.keys(restMetadata).length > 0 ? { metadata: restMetadata } : {}),
  };
}

const InspectViews = ["diff", "diagnostics", "regressions", "effective", "effective-summary"] as const;

function summarizeEffective(rows: ReturnType<typeof inspectEffectiveChanges>) {
  const counts = { added: 0, removed: 0, value: 0, raw: 0, source: 0, overrides: 0 };
  const groups = new Map<string, { section: string; key: string; changes: string[]; before: string | null; after: string | null; consumers: Set<string> }>();
  for (const { path, section, key, before, after } of rows) {
    const changes: (keyof typeof counts)[] = [];
    if (!before || !after) changes.push(before ? "removed" : "added");
    else {
      if (before.value !== after.value) changes.push("value");
      if (before.rawValue !== after.rawValue) changes.push("raw");
      if (before.sourcePath !== after.sourcePath || before.sourceSection !== after.sourceSection || before.sourceKey !== after.sourceKey) changes.push("source");
      const chain = (p: typeof before) => JSON.stringify(p.overridden.map(item => [item.sourcePath, item.value]));
      if (chain(before) !== chain(after)) changes.push("overrides");
    }
    for (const change of changes) counts[change]++;
    const entry = { section: after?.sourceSection ?? before?.sourceSection ?? section, key, changes,
      before: before?.value ?? null, after: after?.value ?? null };
    const id = JSON.stringify(entry);
    const group = groups.get(id) ?? { ...entry, consumers: new Set<string>() };
    group.consumers.add(path);
    groups.set(id, group);
  }
  return { counts, items: [...groups.values()].map(({ consumers, ...item }) => ({
    ...item, consumerCount: consumers.size, examples: [...consumers].slice(0, 3),
  })) };
}

function sectionRanges(project: ProjectIndex, path: string, section: string): readonly (readonly [number, number])[] {
  const nodes = project.configFiles.find((file) => pathKey(file.path) === pathKey(path))?.document.nodes ?? [];
  const headers = nodes.filter((node) => node.kind === "section");
  return headers.flatMap((header, index) => header.name.toLowerCase() === section.toLowerCase()
    ? [[header.line, headers[index + 1]?.line ?? Infinity] as const] : []);
}

function inspectDiff(preflight: Readonly<Record<string, unknown>>, path: string | undefined,
  scope?: { readonly section: string; readonly before: ProjectIndex; readonly after: ProjectIndex }): readonly unknown[] {
  const files = Array.isArray(preflight["files"]) ? preflight["files"].map((file) => object(file, "预检文件")) : [];
  const selected = path === undefined ? undefined : files.find((file) => typeof file["path"] === "string" && pathKey(file["path"]) === pathKey(path));
  if (path !== undefined && selected === undefined) throw new CliUsageError(`该计划未修改文件：${path}`);
  const hunks = (file: Readonly<Record<string, unknown>>) => {
    const diff = file["diff"];
    if (!Array.isArray(diff)) return [];
    const filePath = file["path"];
    if (scope === undefined || typeof filePath !== "string") return diff;
    const before = sectionRanges(scope.before, filePath, scope.section);
    const after = sectionRanges(scope.after, filePath, scope.section);
    const overlaps = (ranges: readonly (readonly [number, number])[], line: unknown, lines: unknown): boolean =>
      typeof line === "number" && Array.isArray(lines) && lines.length > 0 && ranges.some(([start, end]) => start < line + lines.length && line < end);
    return diff.filter((item) => {
      const hunk = object(item, "文件差异段");
      return overlaps(before, hunk["oldStartLine"], hunk["removed"]) || overlaps(after, hunk["newStartLine"], hunk["added"]);
    });
  };
  if (selected !== undefined) return hunks(selected);
  return files.map(({ diff, ...file }) => ({ ...file, hunkCount: hunks({ ...file, diff }).length }))
    .filter((file) => scope === undefined || file.hunkCount > 0);
}

export async function runChangeCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand === "plan") {
    assertNoUnknownOptions(arguments_, ["project", "operations", "candidates", "recipe", "recipe-map", "intent", "created-at", "output", "explicit-action"], ["preview-only", "full-plan", "changed-paths"]);
    const candidateFile = option(arguments_, "candidates");
    const operationFile = option(arguments_, "operations");
    const recipe = option(arguments_, "recipe");
    if (optionValues(arguments_, "recipe").length > 1) throw new CliUsageError("每份变更计划只能指定一个配方");
    if ([candidateFile, operationFile, recipe].filter(value => value !== undefined).length !== 1)
      throw new CliUsageError("请选择 --operations、--candidates 或 --recipe 之一");
    const recipeMap = await readRecipeMapping(arguments_, recipe);
    const input = recipe === undefined ? await readJson(resolve(candidateFile ?? operationFile!))
      : { intent: "导入配方 " + recipe, metadata: { recipeIds: [recipe], ...(recipeMap && { recipeMap }) }, operations: [] };
    const inputObject = Array.isArray(input) ? undefined : object(input, "变更输入文件");
    const rows = Array.isArray(input) ? input : inputObject?.[candidateFile === undefined ? "operations" : "candidates"];
    if (!Array.isArray(rows)) throw new CliUsageError("变更输入必须提供操作或候选配置数组");
    const intent = option(arguments_, "intent") ??
      (typeof inputObject?.["intent"] === "string" ? inputObject["intent"] : undefined);
    if (intent === undefined || intent.trim().length === 0) {
      throw new CliUsageError("change plan 必须通过 --intent 或操作文件提供意图");
    }
    const metadataInput = inputObject?.["metadata"] ?? {};
    const metadata = JsonValueSchema.parse(metadataInput);
    if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
      throw new CliUsageError("变更计划 metadata 必须是对象");
    }
    const explicitActions = optionValues(arguments_, "explicit-action")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    const mergedMetadata: Readonly<Record<string, JsonValue>> = {
      ...metadata,
      ...(explicitActions.length === 0 ? {} : { explicitActions }),
    };
    const createdAt = option(arguments_, "created-at");
    const project = projectLocation(arguments_);
    const loaded = await loadProjectConfig(project);
    const output = option(arguments_, "output");
    const planOutput = (path: string) => resolveProjectArtifact(loaded.root, path, ".rwmod/plans", /\.json$/iu)
      .catch((error: unknown) => { throw new CliUsageError(error instanceof Error ? error.message : String(error)); });
    const requestedTarget = output === undefined ? undefined : await planOutput(output);
    return runWithVisualActivity(loaded.root, { operation: "change-plan" }, async () => {
      const index = await scanProject(project);
      const plan = await prepareChangePlan(index, {
        intent,
        operations: recipe !== undefined ? compileRecipe(index, recipe, recipeMap)
          : candidateFile === undefined ? ChangeOperationSchema.array().parse(rows) : compileConfigCandidates(index, rows),
        metadata: mergedMetadata,
        ...(createdAt === undefined ? {} : { createdAt }),
      });
      if (arguments_.flags.has("preview-only")) {
        return arguments_.flags.has("full-plan") ? { plan } : {
          ...planPreviewSummary(plan), ...(arguments_.flags.has("changed-paths") ? planSummary(plan, undefined, true) : {}),
        };
      }
      const outputPath = requestedTarget ?? await planOutput(`.rwmod/plans/${plan.planHash}.plan.json`);
      await assertVisualAgentActive(index.root);
      await writeCanonicalJson(outputPath, plan);
      return planSummary(plan, outputPath, arguments_.flags.has("changed-paths"));
    });
  }

  if (subcommand === "plans") {
    assertNoUnknownOptions(arguments_, ["project", "offset", "limit"]);
    const { root, config } = await loadProjectConfig(projectLocation(arguments_));
    const folder = await resolveWritableInsideRoot(root, ".rwmod/plans");
    const files = await readdir(folder, { recursive: true, withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return [];
    });
    const history = await listHistory(root);
    const { runs, issueCount } = await latestScenarioRuns(root, config.projectId, undefined, true, true);
    const items = [];
    const invalid = [];
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const path = relative(root, resolve(file.parentPath, file.name)).replaceAll("\\", "/");
      try {
        const plan = ChangePlanSchema.parse(await readJson(await resolveWritableInsideRoot(root, path)));
        if (plan.projectId !== config.projectId || computeChangePlanHash(plan) !== plan.planHash) throw new Error("项目或计划哈希不符");
        const transactions = history.filter(t => t.planHash === plan.planHash).map(t => ({ transactionId: t.transactionId, phase: t.phase }));
        items.push({
          path, planId: plan.planId, planHash: plan.planHash, baseProjectHash: plan.baseProjectHash, transactions,
          runIds: runs.filter(r => r.plan?.planHash === plan.planHash).map(r => r.runId)
        });
      } catch (e) { invalid.push({ path, reason: e instanceof Error ? e.message.slice(0, 160) : String(e) }); }
    }
    const offset = integerOption(arguments_, "offset", 0, { min: 0, max: 2147483647 });
    const limit = integerOption(arguments_, "limit", 10, { min: 1, max: 50 });
    items.sort((a, b) => a.path.localeCompare(b.path, "en"));
    return { total: items.length, offset, limit, invalid, runIssueCount: issueCount, items: items.slice(offset, offset + limit) };
  }
  if (subcommand === "inspect") {
    assertNoUnknownOptions(arguments_, ["project", "plan", "report", "view", "path", "section", "offset", "limit"], ["details", "changed-paths", "values-only"]);
    const requestedPlan = option(arguments_, "plan");
    const requestedReport = option(arguments_, "report");
    if ((requestedPlan === undefined) === (requestedReport === undefined)) throw new CliUsageError("请选择 --plan 或 --report");
    const rawView = option(arguments_, "view") ?? (requestedReport === undefined ? "diff" : "diagnostics");
    const view = InspectViews.find((candidate) => candidate === rawView);
    if (view === undefined) throw new CliUsageError(`--view 必须是 ${InspectViews.join("、")}`);
    const paths = [...new Set(optionValues(arguments_, "path").map(path => path.replaceAll("\\", "/")))];
    const path = paths[0];
    const effective = view === "effective" || view === "effective-summary";
    if (!effective && arguments_.flags.has("values-only")) throw new CliUsageError("--values-only 需要有效配置视图");
    if (paths.length > 1 && !effective) throw new CliUsageError("多个 --path 需要 --view effective");
    const section = option(arguments_, "section");
    const project = projectLocation(arguments_);
    const loaded = requestedPlan === undefined ? undefined : await loadProjectConfig(project);
    const planPath = requestedPlan === undefined ? undefined : resolve(loaded!.root, requestedPlan);
    const plan = planPath === undefined ? undefined : ChangePlanSchema.parse(await readJson(planPath));
    if (arguments_.flags.has("details") && plan !== undefined) return { plan, outputPath: planPath };
    const reportPath = requestedReport === undefined ? undefined : resolve(requestedReport);
    const report = reportPath === undefined ? undefined : object(await readJson(reportPath), "预检报告");
    const preflight = plan === undefined ? object(object(report?.["error"], "预检失败")["details"], "预检报告") : object(plan.metadata["preflight"], "变更计划预检");
    if (arguments_.flags.has("details")) return { reportPath, preflight };

    let all: readonly unknown[];
    let changes: ReturnType<typeof summarizeEffective>["counts"] | undefined;
    if (view === "diagnostics" || view === "regressions") {
      const rows = preflight[view];
      all = (Array.isArray(rows) ? rows : []).map((row) => DiagnosticSchema.parse(row)).filter((diagnostic) =>
        (path === undefined || [diagnostic.path, diagnostic.details["consumerPath"]].some((entry) => typeof entry === "string" && pathKey(entry) === pathKey(path))) &&
        (section === undefined || (typeof diagnostic.details["section"] === "string" && diagnostic.details["section"].toLowerCase() === section.toLowerCase())));
    } else {
      if (plan === undefined && (effective || section !== undefined)) throw new CliUsageError("按节读取差异或查看有效覆盖需要 --plan");
      const snapshots = effective || section !== undefined ? await inspectChangePlanSnapshots(await scanProject(project), plan!) : undefined;
      if (effective) {
        let rows = (paths.length ? paths : [undefined]).flatMap(selected =>
          inspectEffectiveChanges(snapshots!.before, snapshots!.after, { ...(selected === undefined ? {} : { path: selected }), ...(section === undefined ? {} : { section }) }));
        if (arguments_.flags.has("values-only")) rows = rows.filter(row => row.before?.value !== row.after?.value);
        if (view === "effective-summary") {
          const summary = summarizeEffective(rows);
          changes = summary.counts;
          all = summary.items;
        } else all = rows;
      } else all = inspectDiff(preflight, path, snapshots === undefined ? undefined : { ...snapshots, section: section! });
    }
    const offset = integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 });
    const limit = integerOption(arguments_, "limit", 10, { min: 1, max: 50 });
    const items = all.slice(offset, offset + limit);
    const hasMore = offset + items.length < all.length;
    return {
      ...(plan === undefined ? { reportPath, stage: preflight["stage"], failure: preflight["failure"] } : planSummary(plan, planPath!, arguments_.flags.has("changed-paths"))),
      view, ...(changes ? { changes } : {}), ...(paths.length > 1 ? { paths } : path === undefined ? {} : { path }), ...(section === undefined ? {} : { section }),
      total: all.length, offset, hasMore, ...(hasMore ? { nextOffset: offset + items.length } : {}), items,
    };
  }

  if (subcommand === "apply") {
    assertNoUnknownOptions(arguments_, ["project", "plan", "authorize-write"]);
    const project = projectLocation(arguments_);
    const loaded = await loadProjectConfig(project);
    const requestedPlan = requiredOption(arguments_, "plan");
    const planPath = isAbsolute(requestedPlan) ? resolve(requestedPlan) : resolve(loaded.root, requestedPlan);
    const plan = ChangePlanSchema.parse(await readJson(planPath));
    const authorizedPlanHash = option(arguments_, "authorize-write");
    const result = await runWithVisualActivity(loaded.root, { operation: "change-apply" }, () => applyChangePlan(project, plan, {
      actor: "agent",
      ...(authorizedPlanHash === undefined ? {} : { authorizedPlanHash: Sha256Schema.parse(authorizedPlanHash) }),
    }));
    if (!result.applied) throw new ChangeApplyError(result);
    return { ...mutationSummary(result), ...summarizeChangeDiagnostics(plan.baselineDiagnostics, result.diagnostics), diagnosticsQuery: { command: "project diagnose", project: loaded.configPath } };
  }
  throw new CliUsageError("change 子命令必须是 plan、plans、inspect 或 apply");
}

export async function runHistoryCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand === "list") {
    assertNoUnknownOptions(arguments_, ["project", "limit", "offset"], ["details"]);
    const loaded = await loadProjectConfig(projectLocation(arguments_));
    const all = await listHistory(loaded.root);
    const limit = integerOption(arguments_, "limit", 10, { min: 1, max: 50 });
    const offset = integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 });
    const page = all.slice(offset, offset + limit);
    const items = arguments_.flags.has("details")
      ? page
      : page.map(({ entries, ...manifest }) => ({
          ...manifest,
          entryCount: entries.length,
          changedPaths: [...new Set(entries.map((entry) => entry.path))],
        }));
    const hasMore = offset + items.length < all.length;
    return {
      total: all.length,
      count: items.length,
      offset,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
      items,
    };
  }
  if (subcommand === "recover") {
    assertNoUnknownOptions(arguments_, ["project", "transaction-id"]);
    const transactionId = option(arguments_, "transaction-id") ?? arguments_.positionals[0];
    if (transactionId === undefined) throw new CliUsageError("history recover 必须提供事务 ID");
    return recoverHistoryTransaction(projectLocation(arguments_), transactionId);
  }
  if (subcommand === "restore") {
    assertNoUnknownOptions(arguments_, ["project", "transaction-id"]);
    const transactionId = option(arguments_, "transaction-id") ?? arguments_.positionals[0];
    if (transactionId === undefined) throw new CliUsageError("history restore 必须提供事务 ID");
    const loaded = await loadProjectConfig(projectLocation(arguments_));
    return mutationSummary(await runWithVisualActivity(loaded.root, { operation: "history-restore" }, () => restoreHistoryTransaction(projectLocation(arguments_), transactionId, { actor: "agent" })));
  }
  throw new CliUsageError("history 子命令必须是 list、restore 或 recover");
}

export async function runPackCommand(arguments_: ParsedArguments): Promise<unknown> {
  assertNoUnknownOptions(arguments_, ["project", "output"]);
  const output = option(arguments_, "output");
  return packProject(
    projectLocation(arguments_),
    output,
  );
}

export async function runProbeCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand !== "run") throw new CliUsageError("probe 仅支持 run 子命令");
  assertNoUnknownOptions(arguments_, ["project", "toolkit-build-hash", "checker-build-hash"]);
  const toolkitBuildHash = Sha256Schema.parse(requiredOption(arguments_, "toolkit-build-hash"));
  const checker = option(arguments_, "checker-build-hash");
  const expectedCheckerBuildHash = checker === undefined ? undefined : Sha256Schema.parse(checker);
  return runProjectProbe(projectLocation(arguments_), {
    toolkitBuildHash,
    ...(expectedCheckerBuildHash === undefined ? {} : { expectedCheckerBuildHash }),
    onProgress: (message) => {
      if (!arguments_.flags.has("json")) process.stderr.write(`检查进度：${message.completed}${message.total === undefined ? "" : `/${message.total}`}\n`);
    },
  });
}
