import { resolve } from "node:path";
import { ChangePlanSchema, HookEventSchema } from "@rwmod/schema";
import {
  HookError,
  hookGraph,
  hookStatus,
  hookVerification,
  SimulatorScenarioError,
  loadProjectConfig,
  manageHooks,
  prepareHookSync,
  scanProject,
  syncHooks,
  watchHooks,
} from "@rwmod/core";
import { assertNoUnknownOptions, CliUsageError, integerOption, option, optionValues, requiredOption, type ParsedArguments } from "./args.js";
import { readJson, resolveProjectArtifact, writeCanonicalJson } from "./io.js";

type Run = {
  scenario: string; runId: string | null; ok: boolean; phase: string | null; evidenceWritten: boolean;
  assertions: { assertionId: string; passed: boolean; rejection?: unknown }[];
  error?: { code: string; message: string } | null;
};

async function verify(project: string, args: ParsedArguments, stderr: (s: string) => void) {
  assertNoUnknownOptions(args, ["project", "plan", "jobs", "local-config", "timeout-ms", "startup-timeout-ms", "wait-timeout-ms", "limit"]);
  const { recommendSimulatorRuns } = await import("./simulator-recommend.js");
  const { runSimulatorCommand } = await import("./simulator.js");
  const index = await scanProject(project);
  const path = await resolveProjectArtifact(index.root, requiredOption(args, "plan"), ".rwmod/plans", /\.json$/iu);
  const plan = ChangePlanSchema.parse(await readJson(path));
  const impact = await hookVerification(index, plan);
  const limit = integerOption(args, "limit", 3, { min: 1, max: 100 });
  const recommended = await recommendSimulatorRuns(project, path, false, limit);
  if (recommended.planHash !== plan.planHash) throw new CliUsageError("推荐期间计划已变化，请重试");
  const scenarios = [...impact.scenarios];
  for (const { path } of recommended.recommendations) {
    if (!scenarios.some(s => s.path === path)) scenarios.push({ path, rules: [], assertions: [] });
  }
  const summary = { planHash: plan.planHash, directPaths: plan.metadata["hooks"] ? impact.directPaths : recommended.direct, derivedPaths: impact.derivedPaths,
    recommended: recommended.recommended, gaps: recommended.gaps, invalidCount: recommended.invalidCount };
  if (!scenarios.length) throw new HookError("RWMOD_HOOK_UNCOVERED", "没有可覆盖候选计划的场景", { ...summary, status: "uncovered" });
  const options = new Map(args.options);
  options.delete("plan");
  options.delete("limit");
  options.set("candidate-plan", [path]);
  const batch = await runSimulatorCommand("run", {
    options, flags: args.flags, positionals: scenarios.map(s => s.path),
  }, stderr).catch(error => {
    if (error instanceof SimulatorScenarioError && error.code === "scenario_batch_failed") return error.details;
    throw error;
  }) as { plan: { planHash: string }; runs: Run[] };
  if (batch.plan.planHash !== plan.planHash) throw new CliUsageError("运行期间计划已变化，请重试");
  const results = scenarios.map((s, i) => {
    const run = batch.runs[i];
    const missing = s.assertions.filter(id => !run?.assertions.some(a => a.assertionId === id && a.passed && !a.rejection));
    const status = run && (run.phase === "evidence" || run.phase === "record") ? "missingEvidence"
      : run && (!run.ok || run.assertions.some(a => !a.passed)) ? "failed"
      : !run?.runId || !run.evidenceWritten ? "missingEvidence" : !run.assertions.length || missing.length ? "uncovered" : "passed";
    return { ...s, runId: run?.runId ?? null, status, missing, assertionCount: run?.assertions.length ?? 0,
      ...(run?.error && { code: run.error.code, message: run.error.message.slice(0, 512) }) };
  });
  const status = ["failed", "missingEvidence", "uncovered"].find(state => results.some(r => r.status === state)) ?? "passed";
  const report = { ...summary, status, results };
  if (status !== "passed") throw new HookError("RWMOD_HOOK_VERIFY", "候选计划未通过全部场景验证", report);
  return report;
}

export async function runHooksCommand(
  action: string | undefined,
  args: ParsedArguments,
  stderr: (s: string) => void,
): Promise<unknown> {
  const project = resolve(option(args, "project") ?? process.cwd());
  if (args.positionals.length) throw new CliUsageError("hooks 不接受位置参数");
  if (action === "install") {
    assertNoUnknownOptions(args, ["project", "manifest", "auto"], ["trust-tool"]);
    const auto = option(args, "auto")?.split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((s) => HookEventSchema.parse(s));
    return manageHooks(project, {
      action,
      manifests: optionValues(args, "manifest"),
      ...(auto ? { auto } : {}),
      trustTool: args.flags.has("trust-tool"),
    });
  }
  if (action === "disable" || action === "uninstall") {
    assertNoUnknownOptions(args, ["project", "id"]);
    return manageHooks(project, { action, id: requiredOption(args, "id") });
  }
  if (action === "verify") return verify(project, args, stderr);
  if (action === "list") {
    assertNoUnknownOptions(args, ["project"]);
    return hookStatus(await loadProjectConfig(project));
  }
  if (action === "explain" || action === "graph") {
    assertNoUnknownOptions(args, ["project", "id", "target", "unit", "section", "key", "limit", ...(action === "explain" ? ["section-prefix"] : [])]);
    const target = option(args, "target"), sectionPrefix = option(args, "section-prefix"), id = option(args, "id");
    const unit = option(args, "unit"), section = option(args, "section"), key = option(args, "key");
    if (action === "explain" && !(id || target || unit || section || key)) throw new CliUsageError("请指定规则、包、写槽、单位、节或键");
    const index = await scanProject(project);
    return (action === "graph" ? hookGraph : hookStatus)(index, id, {
      ...(target ? { target } : {}), ...(sectionPrefix ? { sectionPrefix } : {}),
      ...(unit ? { unit } : {}), ...(section ? { section } : {}), ...(key ? { key } : {}),
      limit: integerOption(args, "limit", 10, { min: 1, max: 100 }),
    });
  }
  if (action === "check") {
    assertNoUnknownOptions(args, ["project"]);
    const result = await prepareHookSync(await scanProject(project), "check");
    if (result.plan) {
      const { plan, ...summary } = result;
      throw new HookError("RWMOD_HOOK_DRIFT", "派生内容已过期", { ...summary, planHash: plan.planHash });
    }
    return result;
  }
  if (action === "watch") {
    assertNoUnknownOptions(args, ["project", "debounce-ms"]);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      return await watchHooks(
        await scanProject(project),
        controller.signal,
        (event) => stderr(JSON.stringify(event) + "\n"),
        integerOption(args, "debounce-ms", 250, { min: 25, max: 10000 }),
      );
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
  if (action !== "sync") throw new CliUsageError("请使用 hooks --help 查看可用操作");
  assertNoUnknownOptions(args, ["project", "output"], ["preview-only", "apply", "full-plan", "full"]);
  const index = await scanProject(project);
  const previewOnly = args.flags.has("preview-only");
  const result = await syncHooks(index, "sync", { previewOnly, full: args.flags.has("full"), ...(args.flags.has("apply") ? { apply: true } : {}) });
  if (result.status !== "planned") return result;
  const { plan, ...summary } = result;
  const outputPath = previewOnly
    ? undefined
    : await resolveProjectArtifact(
        index.root,
        option(args, "output") ?? ".rwmod/plans/" + plan.planHash + ".plan.json",
        ".rwmod/plans",
        /\.json$/iu,
      );
  if (outputPath) await writeCanonicalJson(outputPath, plan);
  return {
    ...summary,
    previewOnly,
    outputPath,
    planId: plan.planId,
    planHash: plan.planHash,
    operations: plan.operations,
    ...(args.flags.has("full-plan") ? { plan } : {}),
  };
}
