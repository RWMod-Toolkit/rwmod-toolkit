import { watchFile, unwatchFile } from "node:fs";
import { join } from "node:path";
import { applyChangePlan, ChangeApplyError, prepareHookSync } from "./change.js";
import { automaticHooks, loadHooks, registryFile } from "./hook-registry.js";
import { blocked } from "./hook-selectors.js";
import { acquireLockFile } from "./project-lock.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { ProjectIndexWatcher } from "./project-watcher.js";
import { scanProject } from "./scan.js";
import { runWithVisualActivity } from "./visual-client.js";
import type { ProjectIndex } from "./types.js";

export { automaticHooks, manageHooks } from "./hook-registry.js";
export { hookGraph, hookStatus, hookVerification } from "./hook-engine.js";
export { HookError } from "./hook-selectors.js";

export async function syncHooks(
  index: ProjectIndex,
  event: "sync" | "watch" | "sim-sync",
  options: {
    apply?: boolean;
    previewOnly?: boolean;
    full?: boolean;
    signal?: AbortSignal;
    applyPlan?: typeof applyChangePlan;
  } = {},
) {
  const result = await prepareHookSync(index, event, options.signal, {
    full: options.full === true, publishUnchanged: !options.previewOnly,
  });
  if (!result.plan || options.previewOnly || !(options.apply ?? result.auto)) return result;
  if (!index.config.permissions.write)
    blocked("项目未开启写入，请先使用包含实际修改的首次授权计划", { projectId: index.config.projectId });
  options.signal?.throwIfAborted();
  const plan = result.plan;
  const applied = await runWithVisualActivity(index.root, { operation: "change-apply" }, () =>
    (options.applyPlan ?? applyChangePlan)(index.configPath, plan, { actor: "agent" }),
  );
  if (!applied.applied) throw new ChangeApplyError(applied);
  return {
    status: "applied" as const,
    changedPaths: applied.changedPaths,
    report: result.report,
    planHash: plan.planHash,
    planId: plan.planId,
    transactionId: applied.transactionId,
    rollback: { command: "history restore", transactionId: applied.transactionId },
    projectHash: applied.projectHash,
  };
}

export async function syncHooksForSimulator(project: string) {
  const { loadProjectConfig } = await import("./config.js");
  const loaded = await loadProjectConfig(project);
  if (!(await automaticHooks(loaded, "sim-sync")).length) return;
  const result = await syncHooks(await scanProject(loaded.configPath), "sim-sync");
  if (result.status === "planned") blocked("仿真同步前仍有未应用的派生修改");
  return result;
}

/** 显式启动的前台任务。普通 ProjectIndexWatcher 仍只维护内存索引。 */
export async function watchHooks(index: ProjectIndex, signal: AbortSignal, notify: (result: unknown) => void, debounceMs = 250) {
  const ctx = await loadHooks(index, "watch");
  if (!ctx?.rules.length) blocked("没有登记 watch 模式的规则");
  const lock = await acquireLockFile(
    await resolveWritableInsideRoot(index.root, ".rwmod/hooks-state/watch.lock"),
    "hooks.watch",
    true,
  );
  let pending = false,
    running: Promise<void> | undefined,
    timer: NodeJS.Timeout | undefined;
  let latest: ProjectIndex | undefined;
  const refresh = (snapshot?: ProjectIndex) => {
    latest = snapshot;
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = true;
      running ??= (async () => {
        while (pending && !signal.aborted) {
          pending = false;
          const next = latest;
          latest = undefined;
          try {
            notify(await syncHooks(next ?? (await scanProject(index.configPath)), "watch", { signal }));
          } catch (error) {
            notify({
              status: error instanceof Error && "code" in error && error.code === "RWMOD_HOOK_BLOCKED" ? "blocked" : "failed",
              message: String(error),
              ...(error instanceof Error && "details" in error ? { details: error.details } : {}),
            });
          }
        }
      })().finally(() => {
        running = undefined;
      });
    }, debounceMs);
  };
  const watcher = new ProjectIndexWatcher(index.configPath, {
    debounceMs,
    onIndex: refresh,
    onError: (message) => notify({ status: "failed", message }),
  });
  const files = new Set<string>();
  const invalidate = () => refresh();
  const registry = registryFile(index.root);
  const registrationChanged = async () => {
    try {
      if ((await loadHooks(index, "watch"))?.registry.key === ctx.registry.key) return;
      notify({ status: "restartRequired", message: "登记已变化，请重启 hooks watch 以重新加载监听范围" });
    } catch (error) { notify({ status: "blocked", message: String(error) }); }
  };
  try {
    for (const { binding, folder, rule } of ctx.rules) {
      files.add(join(index.root, binding.manifest));
      for (const s of rule.reads) if (s.mode === "data") files.add(join(folder, s.path));
      const c = rule.compute;
      if (c.op === "tool") for (const dep of [c.entry, ...c.dependencies]) files.add(join(folder, dep));
    }
    watchFile(registry, { interval: 500 }, registrationChanged);
    for (const file of files) watchFile(file, { interval: 500 }, invalidate);
    await watcher.start();
    notify({ status: "watching", pid: process.pid, projectId: index.config.projectId });
    if (!signal.aborted) await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
  } finally {
    watcher.stop();
    unwatchFile(registry, registrationChanged);
    for (const file of files) unwatchFile(file, invalidate);
    clearTimeout(timer);
    await running;
    await lock.release();
  }
  return { status: "stopped" };
}
