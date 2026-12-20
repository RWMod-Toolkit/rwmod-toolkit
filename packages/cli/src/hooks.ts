import { resolve } from "node:path";
import { HookEventSchema } from "@rwmod/schema";
import {
  HookError,
  hookGraph,
  hookStatus,
  loadProjectConfig,
  manageHooks,
  prepareHookSync,
  scanProject,
  syncHooks,
  watchHooks,
} from "@rwmod/core";
import { assertNoUnknownOptions, CliUsageError, integerOption, option, optionValues, requiredOption, type ParsedArguments } from "./args.js";
import { resolveProjectArtifact, writeCanonicalJson } from "./io.js";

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
  if (action === "list" || action === "explain") {
    assertNoUnknownOptions(args, action === "list" ? ["project"] : ["project", "id", "target", "section-prefix", "limit"]);
    if (action === "list") return hookStatus(await loadProjectConfig(project));
    const target = option(args, "target"), sectionPrefix = option(args, "section-prefix");
    const index = await scanProject(project);
    return hookStatus(index, requiredOption(args, "id"), {
      ...(target ? { target } : {}), ...(sectionPrefix ? { sectionPrefix } : {}),
      limit: integerOption(args, "limit", 10, { min: 1, max: 100 }),
    });
  }
  if (action === "graph") {
    assertNoUnknownOptions(args, ["project"]);
    return hookGraph(await scanProject(project));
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
  assertNoUnknownOptions(args, ["project", "output"], ["preview-only", "apply", "full-plan"]);
  const index = await scanProject(project);
  const previewOnly = args.flags.has("preview-only");
  const result = await syncHooks(index, "sync", { previewOnly, ...(args.flags.has("apply") ? { apply: true } : {}) });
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
