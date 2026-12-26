import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, parse, sep } from "node:path";
import {
  canonicalJson,
  HookManifestSchema,
  HookTargetSchema,
  sha256,
  type HookRule,
  type HookEvent,
  type HookTarget,
  type HookToolResult,
  type JsonValue,
} from "@rwmod/schema";
import { normalizeRelativePath, normalizeMutableProjectPath, resolveWritableInsideRoot } from "./paths.js";
import { blocked, configFile, readTarget, selectInput, text, type CollectionStats } from "./hook-selectors.js";
import { acquireProjectLock, PROJECT_WRITE_LOCK_PATH } from "./project-lock.js";
import { scanProject } from "./scan.js";
import { isConfigCandidatePath } from "./pack.js";
import type { ProjectIndex } from "./types.js";

export type Binding = {
  id: string;
  version: string;
  manifest: string;
  digest: string;
  enabled: boolean;
  auto: HookEvent[];
  executables: Record<string, string>;
  owned: Record<string, string>;
  prior?: Record<string, string[]>;
  cache: Record<string, Record<string, string>>;
  replay?: Record<string, {
    projectHash: string;
    transactionId: string | null;
    agreed: string[];
    diagnostics: HookToolResult["diagnostics"];
  }>;
};
export type Registry = {
  apiVersion: 1;
  root: string;
  projectId: string;
  key: string;
  packages: Binding[];
  last?: { projectHash: string; transactionId: string; restored: boolean; checked?: string[]; inputs?: string };
};
export type InstalledRule = { captureRule?: HookRule; planCheck?: boolean; rule: HookRule; binding: Binding; folder: string; data: Map<string, unknown> };
type FileTiming = { fileReadMs: number; fileHashMs: number };
export type HookContext = FileTiming & { registry: Registry; rules: InstalledRule[]; inactive: InstalledRule[]; packageInputs: Record<string, string>; fingerprint: string; inputs: string; loadMs: number };
export type HookTrigger = HookEvent | "check";
export const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));
export const digest = (value: unknown) => sha256(canonicalJson(json(value)));
export const targetId = (s: HookTarget) => {
  const { as: _, missing: __, ...target } = s;
  if (target.ownership === "key")
    return digest({
      ...target,
      section: target.section.toLowerCase(),
      key: target.key.toLowerCase(),
      occurrence: target.occurrence ?? 1,
      sectionOccurrence: target.sectionOccurrence ?? 1,
    });
  return digest(target);
};
const marker = ".rwmod/hooks-state/enabled";
function rootKey(root: string) {
  return process.platform === "win32" ? root.replaceAll("\\", "/").toLowerCase() : root;
}
export function registryFile(root: string) {
  const base = process.env["RWMOD_HOOKS_HOME"] ?? join(homedir(), ".rwmod-toolkit", "hooks");
  if (!isAbsolute(base)) blocked("RWMOD_HOOKS_HOME 必须是绝对目录");
  const rel = relative(root, base);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) blocked("钩子信任登记必须位于模组外");
  return join(base, sha256(rootKey(root)) + ".json");
}
async function optional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}
async function atomic(path: string, body: string) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, body, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
async function registered(index: Pick<ProjectIndex, "root" | "config">, installing = false): Promise<Registry | undefined> {
  const path = registryFile(index.root);
  const raw = await optional(path);
  if (raw === undefined) {
    if (!installing && (await optional(await resolveWritableInsideRoot(index.root, marker))) !== undefined)
      blocked("本机缺少钩子登记，请核对 RWMOD_HOOKS_HOME 或重新安装");
    return undefined;
  }
  const volume = parse(path).root;
  await resolveWritableInsideRoot(volume, relative(volume, path));
  const reg: Registry = JSON.parse(raw);
  if (
    reg.apiVersion !== 1 ||
    reg.root !== rootKey(index.root) ||
    reg.projectId !== index.config.projectId ||
    !Array.isArray(reg.packages) ||
    !/^[0-9a-f]{64}$/u.test(reg.key)
  )
    blocked("项目与本机钩子登记不一致");
  return reg;
}
export async function saveRegistry(index: ProjectIndex, reg: Registry) {
  const path = registryFile(index.root);
  if (process.platform === "win32" && /^C:/iu.test(path)) blocked("请设置非系统盘的 RWMOD_HOOKS_HOME");
  const volume = parse(path).root;
  await resolveWritableInsideRoot(volume, relative(volume, path));
  const active = reg.packages.some((p) => p.enabled);
  const flag = await resolveWritableInsideRoot(index.root, marker);
  const prior = await optional(flag);
  if (active && prior !== "1\n") await atomic(flag, "1\n");
  const body = canonicalJson(json(reg));
  if (body !== (await optional(path))) await atomic(path, body);
  if (!active && prior !== undefined) await rm(flag, { force: true });
}

async function acquireHookLock(root: string, action: string) {
  const existing = await optional(await resolveWritableInsideRoot(root, PROJECT_WRITE_LOCK_PATH));
  const recoverStale = !!existing && /"operation"\s*:\s*"hooks\.(install|disable|uninstall|cache)"/u.test(existing);
  return acquireProjectLock(root, "hooks." + action, { recoverStale });
}

export async function saveUnchangedCache(index: ProjectIndex, registry: Registry, prior: string) {
  const lock = await acquireHookLock(index.root, "cache");
  try {
    if (digest(registry) === prior) return;
    const current = await registered(index);
    if (!current || digest(current) !== prior) blocked("同步期间登记已更新，请重试");
    await saveRegistry(index, registry);
  } finally {
    await lock.release();
  }
}
async function file(root: string, path: string) {
  const full = await resolveWritableInsideRoot(root, path);
  const info = await stat(full);
  if (!info.isFile() || info.size > 16 * 1024 * 1024) blocked("钩子文件无效或过大：" + path);
  return readFile(full);
}
export async function runtimePath(folder: string, c: Extract<HookRule["compute"], { op: "tool" }>) {
  if (!c.interpreter) return resolveWritableInsideRoot(folder, c.entry);
  if (c.interpreter === "node") return process.execPath;
  if (!isAbsolute(c.interpreter)) blocked("解释器请使用 node 或已安装程序的绝对路径");
  return realpath(c.interpreter);
}
// 只有命中的编号可以进入工具的 targets，文件路径和键名始终固定。
export function expandHookTargets(index: ProjectIndex, rule: HookRule): HookRule {
  if (!rule.writes.some(t => t.ownership === "key" && t.capture)) return rule;
  const writes: HookTarget[] = [];
  const slots = new Set<string>(), keys = new Set<string>();
  function add(t: HookTarget) {
    const key = targetId(t);
    if (writes.length >= 4096 || slots.has(t.as) || keys.has(key)) blocked("捕获目标重复或超过上限", { ruleId: rule.id, target: t });
    slots.add(t.as);
    keys.add(key);
    writes.push(t);
  }
  for (const t of rule.writes) {
    if (t.ownership !== "key" || !t.capture) { add(t); continue; }
    const { capture, ...base } = t;
    const selector = rule.reads.find(s => s.as === capture.input);
    if (selector?.mode !== "collection") blocked("找不到捕获集合", { capture });
    const { value } = selectInput(index, selector, new Map());
    if (!Array.isArray(value)) blocked("捕获源必须是集合", { capture });
    for (const row of value) {
      const section = row.section;
      if (!section?.startsWith(capture.prefix)) continue;
      const n = section.slice(capture.prefix.length);
      if (!/^(?:0|[1-9][0-9]*)$/u.test(n) || +n < capture.min || +n > capture.max)
        blocked("捕获编号不合法或超出授权范围", { ruleId: rule.id, section, capture });
      add(HookTargetSchema.parse({ ...base, as: t.as.replaceAll("{n}", n), section: t.section.replaceAll("{n}", n) }));
    }
  }
  return { ...rule, writes };
}

async function inspectPackage(
  index: Pick<ProjectIndex, "root" | "config">,
  manifest: string,
  trust: boolean,
  installed?: Binding,
  timing: FileTiming = { fileReadMs: 0, fileHashMs: 0 },
  runtimes = new Map<string, string>(),
) {
  async function read(path: string, root?: string) {
    const start = performance.now();
    const bytes = await (root ? file(root, path) : readFile(path));
    const hashStart = performance.now();
    timing.fileReadMs += hashStart - start;
    const hash = sha256(bytes);
    timing.fileHashMs += performance.now() - hashStart;
    return { bytes, hash };
  }
  if (
    !manifest.startsWith(".rwmod/hooks/") ||
    normalizeRelativePath(manifest) !== manifest ||
    /[:\\]|[ .](?:\/|$)/u.test(manifest)
  )
    blocked("清单应位于 .rwmod/hooks/ 下");
  const { bytes, hash: manifestHash } = await read(manifest, index.root);
  if (installed && digest([manifestHash, installed.executables]) !== installed.digest)
    blocked("规则清单已变化，请重新 install：" + installed.id);
  const parsed = HookManifestSchema.parse(JSON.parse(text(bytes).replace(/^\uFEFF/u, "")));
  const rules = "rules" in parsed ? parsed.rules : [parsed];
  if ("rules" in parsed && parsed.scenarios) {
    for (const rule of rules) rule.scenarios = [...parsed.scenarios, ...(rule.scenarios ?? [])];
  }
  const folder = dirname(await resolveWritableInsideRoot(index.root, manifest));
  const executables: Record<string, string> = {};
  const data = new Map<string, { value: unknown; hash: string }>();
  for (const rule of rules) {
    for (const s of rule.reads)
      if (s.mode === "data" && !data.has(s.path)) {
        const { bytes, hash } = await read(s.path, folder);
        data.set(s.path, { hash, value: JSON.parse(text(bytes).replace(/^\uFEFF/u, "")) });
      }
    const c = rule.compute;
    if (c.op !== "tool") continue;
    if (!trust) blocked("该规则运行本机可信程序，未隔离文件系统。安装时需显式提供 --trust-tool", { ruleId: rule.id });
    const runtime = await runtimePath(folder, c);
    for (const dep of [c.entry, ...c.dependencies]) executables["file:" + dep] ??= (await read(dep, folder)).hash;
    if (c.interpreter) {
      const hash = runtimes.get(runtime) ?? (await read(runtime)).hash;
      runtimes.set(runtime, hash);
      executables["runtime:" + c.interpreter] = hash;
    }
  }
  return {
    id: parsed.id,
    version: parsed.version,
    digest: digest([manifestHash, executables]),
    rules,
    folder,
    executables,
    data,
  };
}
export async function loadHooks(
  index: Pick<ProjectIndex, "root" | "config">,
  event: HookTrigger,
  candidate?: ProjectIndex,
): Promise<HookContext | undefined> {
  const start = performance.now();
  const registry = await registered(index);
  if (!registry?.packages.some((p) => p.enabled)) return;
  const rules: InstalledRule[] = [], inactive: InstalledRule[] = [];
  const planChecks: InstalledRule[] = [];
  const sources = [];
  const timing = { fileReadMs: 0, fileHashMs: 0 }, runtimes = new Map<string, string>();
  const packageInputs: Record<string, string> = {};
  const seen = new Set<string>();
  for (const binding of registry.packages.filter((p) => p.enabled)) {
    const pkg = await inspectPackage(index, binding.manifest, Object.keys(binding.executables).length > 0, binding, timing, runtimes).catch(
      (error) => blocked("已登记的钩子包无法核验：" + binding.id + "，" + String(error), { packageId: binding.id }),
    );
    if (pkg.digest !== binding.digest || pkg.id !== binding.id)
      blocked("规则清单、程序或依赖已变化，请重新 install：" + binding.id);
    sources.push([binding.id, binding.digest, binding.auto, [...pkg.data].map(([path, d]) => [path, d.hash])]);
    packageInputs[binding.id] = digest(sources.at(-1));
    for (const declared of pkg.rules) {
      const snapshot = candidate ?? ("configFiles" in index ? index as ProjectIndex : undefined);
      const rule = snapshot ? expandHookTargets(snapshot, declared) : declared;
      if (seen.has(rule.id)) blocked("规则 ID 重复：" + rule.id);
      seen.add(rule.id);
      const selected =
        event === "check" ||
        (event === "sync"
          ? rule.events.includes("sync")
          : binding.auto.includes(event) && (rule.events.includes(event) || (event !== "plan" && rule.events.includes("sync"))));
      const planCheck =
        !selected && event !== "plan" && rule.kind === "check" && binding.auto.includes("plan") && rule.events.includes("plan");
      if (!selected && !planCheck) {
        inactive.push({ rule, binding, folder: pkg.folder, data: new Map() });
        continue;
      }
      for (const target of rule.writes) {
        if (!isConfigCandidatePath(index.config, target.path)) blocked("受管目标不在项目配置范围内", { ruleId: rule.id, target });
      }
      (planCheck ? planChecks : rules).push({
        rule,
        ...(rule !== declared ? { captureRule: declared } : {}),
        binding,
        planCheck,
        folder: pkg.folder,
        data: new Map([...pkg.data].map(([k, v]) => [k, v.value])),
      });
    }
  }
  if (rules.some((item) => item.rule.kind === "derive")) rules.push(...planChecks);
  return { registry, rules, inactive, packageInputs, inputs: digest(sources), fingerprint: digest([2, sources, registry.packages.map((b) => b.owned)]),
    fileReadMs: Math.round(timing.fileReadMs), fileHashMs: Math.round(timing.fileHashMs), loadMs: Math.round(performance.now() - start) };
}
export function attest(registry: Registry, payload: unknown) {
  return createHmac("sha256", registry.key)
    .update(canonicalJson(json(payload)))
    .digest("hex");
}

export async function manageHooks(
  project: string,
  request: {
    action: "install" | "disable" | "uninstall";
    manifest?: string;
    manifests?: readonly string[];
    id?: string;
    auto?: HookEvent[];
    trustTool?: boolean;
  },
) {
  const { loadProjectConfig } = await import("./config.js");
  const loaded = await loadProjectConfig(project);
  const lock = await acquireHookLock(loaded.root, request.action);
  try {
    const index = await scanProject(loaded.configPath);
    const registry: Registry = (await registered(index, request.action === "install")) ?? {
      apiVersion: 1,
      root: rootKey(index.root),
      projectId: index.config.projectId,
      key: randomBytes(32).toString("hex"),
      packages: [],
    };
    const before = digest(registry.packages);
    if (request.action !== "install" && !registry.packages.some((b) => b.id === request.id))
      return { changed: false, packages: registry.packages.map(summary) };
    const updates: { id: string; oldAuto: HookEvent[] | null; newAuto: HookEvent[] }[] = [];
    if (request.action === "install") {
      const manifests = request.manifests ?? [request.manifest ?? ""];
      if (!manifests.length) blocked("缺少规则清单");
      const reviewed = new Map<string, Awaited<ReturnType<typeof inspectPackage>>>();
      for (const manifest of manifests) {
        const p = await inspectPackage(index, manifest, request.trustTool === true);
        if (reviewed.has(p.id)) blocked("重复的规则包：" + p.id);
        reviewed.set(p.id, p);
        const old = registry.packages.find((b) => b.id === p.id);
        const auto = [...new Set(request.auto ?? old?.auto ?? ["plan" as const])].sort();
        updates.push({ id: p.id, oldAuto: old?.auto ?? null, newAuto: auto });
        const binding: Binding = {
          id: p.id,
          version: p.version,
          manifest,
          digest: p.digest,
          enabled: true,
          auto,
          executables: p.executables,
          owned: {},
          ...(old?.prior ? { prior: old.prior } : {}),
          cache: old?.digest === p.digest ? old.cache : {},
          ...(old?.replay && old.digest === p.digest ? { replay: old.replay } : {}),
        };
        for (const r of p.rules)
          for (const t of expandHookTargets(index, r).writes) {
            normalizeMutableProjectPath(t.path);
            if (!isConfigCandidatePath(index.config, t.path)) blocked("受管目标不在项目配置范围内", { ruleId: r.id, target: t });
            await resolveWritableInsideRoot(index.root, t.path);
            const key = targetId(t);
            const current = readTarget(index, t).value;
            if (
              !old?.owned[key] &&
              t.ownership === "line" &&
              t.expectedHash &&
              (current === null || sha256(current) !== t.expectedHash)
            )
              blocked("目标行初始摘要不符", { target: t });
            binding.owned[key] = old?.owned[key] ?? digest(current);
          }
        registry.packages = [...registry.packages.filter((b) => b.id !== p.id), binding].sort((a, b) =>
          a.id.localeCompare(b.id, "en"),
        );
      }
      const all = new Set<string>();
      for (const b of registry.packages.filter((b) => b.enabled)) {
        const pkg = reviewed.get(b.id) ?? await inspectPackage(index, b.manifest, !!Object.keys(b.executables).length, b);
        if (b.digest !== pkg.digest || pkg.id !== b.id) blocked("规则包需一并复核安装：" + b.id);
        for (const rule of pkg.rules) {
          if (all.has(rule.id)) blocked("规则 ID 重复：" + rule.id);
          all.add(rule.id);
        }
      }
    } else {
      if (!request.id) blocked("缺少规则包 ID");
      if (request.action === "disable")
        for (const b of registry.packages) {
          if (b.id === request.id) b.enabled = false;
        }
      else registry.packages = registry.packages.filter((b) => b.id !== request.id);
    }
    const changed = before !== digest(registry.packages);
    if (changed) {
      registry.key = randomBytes(32).toString("hex");
      for (const binding of registry.packages) {
        binding.cache = {};
        delete binding.replay;
      }
      delete registry.last;
    }
    await saveRegistry(index, registry);
    return { changed, updates, packages: registry.packages.map(summary) };
  } finally {
    await lock.release();
  }
}
export const summary = ({ id, version, manifest, digest, enabled, auto, executables }: Binding) => ({
  id,
  version,
  manifest,
  digest,
  enabled,
  auto,
  trustedExternal: Object.keys(executables).length > 0,
});
export type ExplainOptions = { target?: string; unit?: string; section?: string; key?: string; sectionPrefix?: string; limit?: number };

export function explainRule(index: ProjectIndex, item: InstalledRule, options: ExplainOptions, targets: HookTarget[]) {
  const limit = options.limit ?? 10;
  const inputs = item.rule.reads.map(s => {
    const stats: Record<string, CollectionStats> = {};
    const input = selectInput(index, s, item.data, stats);
    const changed = item.binding.cache[item.rule.id]?.[s.as] !== sha256(JSON.stringify({ selector: s, ...input }));
    if (s.mode === "data") return { selector: s, changed };
    if (Array.isArray(input.value)) return { selector: s, changed, stats: stats[s.as], total: input.value.length, rows: input.value.slice(0, limit) };
    return { selector: s, changed, ...input };
  });
  const outputs = targets.slice(0, limit).map(t => {
    const current = readTarget(index, t);
    return { target: t, range: current.range, excerpt: current.value?.slice(0, 512) ?? null,
      matchesOwned: digest(current.value) === item.binding.owned[targetId(t)] };
  });
  const prefix = options.sectionPrefix;
  const sections = [];
  if (prefix) {
    const groups = new Map<string, { path: string; key: string; slots: string[] }>();
    for (const t of targets) {
      if (t.ownership !== "key" || !t.section.startsWith(prefix)) continue;
      const key = t.path + "\0" + t.key;
      const group = groups.get(key) ?? { path: t.path, key: t.key, slots: [] };
      group.slots.push(t.section);
      groups.set(key, group);
    }
    for (const { path, key, slots } of groups.values()) {
      const counts = new Map<string, number>();
      for (const node of configFile(index, path)?.document.nodes ?? []) {
        if (node.kind === "section" && node.name.startsWith(prefix)) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
      }
      const names = [...counts.keys()];
      const number = (name: string) => /^\d+$/u.test(name.slice(prefix.length));
      sections.push({ path, key, prefix,
        missingSlots: names.filter(name => number(name) && !slots.includes(name)),
        missingSections: slots.filter(name => !counts.has(name)),
        duplicates: [...new Set([...names.filter(name => counts.get(name)! > 1), ...slots.filter((name, i) => slots.indexOf(name) !== i)])],
        invalidSuffix: [...new Set([...names, ...slots].filter(name => !number(name)))],
      });
    }
  }
  return { inputs, outputs, totalTargets: targets.length, sections };
}

export async function automaticHooks(index: Pick<ProjectIndex, "root" | "config">, event: HookEvent) {
  const registry = await registered(index);
  return registry?.packages.filter(p => p.enabled && p.auto.includes(event)).map(summary) ?? [];
}

export async function hookList(index: Pick<ProjectIndex, "root" | "config">) {
  const registry = await registered(index, true);
  const directory = dirname(registryFile(index.root));
  const unregistered = [];
  const home = await resolveWritableInsideRoot(index.root, ".rwmod/hooks");
  const entries = await readdir(home, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = `.rwmod/hooks/${entry.name}/manifest.json`;
    if (registry?.packages.some(p => p.manifest === path)) continue;
    if (await stat(await resolveWritableInsideRoot(index.root, path)).then(s => s.isFile(), error => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) unregistered.push(path);
  }
  const missingRegistry = !registry && (await optional(await resolveWritableInsideRoot(index.root, marker))) !== undefined;
  const packages = [];
  const active = new Set<string>(), required = new Set<string>();
  for (const binding of registry?.packages ?? []) {
    try {
      const pkg = await inspectPackage(index, binding.manifest, !!Object.keys(binding.executables).length, binding);
      const changed = Object.keys(binding.executables).filter(key => binding.executables[key] !== pkg.executables[key]);
      if (binding.enabled) for (const rule of pkg.rules) {
        active.add(rule.id);
        for (const dep of rule.dependsOn) required.add(dep);
      }
      packages.push({ ...summary(binding), matches: pkg.digest === binding.digest, changed });
    } catch (error) {
      packages.push({ ...summary(binding), matches: false, error: String(error) });
    }
  }
  const missingDependencies = [...required].filter(id => !active.has(id));
  const owner = await optional(await resolveWritableInsideRoot(index.root, ".rwmod/hooks-state/watch.lock"));
  let pid = 0;
  try {
    pid = Number(owner ? JSON.parse(owner).pid : undefined);
  } catch {
    /* 创建锁与写入 PID 之间不报告运行中。 */
  }
  let watching = false;
  if (Number.isSafeInteger(pid) && pid > 0)
    try {
      process.kill(pid, 0);
      watching = true;
    } catch {
      /* 进程已退出 */
    }
  return { directory, packages, missingDependencies, unregistered, missingRegistry, watching,
    reinstall: packages.filter(p => !p.matches).map(p => ({ action: "install", manifest: p.manifest, reviewTool: p.trustedExternal })),
    last: registry?.last ?? null };
}
export function rememberTarget(binding: Binding, key: string, value: string) {
  const previous = binding.owned[key];
  if (previous === value) return;
  if (previous) {
    const hashes = ((binding.prior ??= {})[key] ??= []);
    if (!hashes.includes(previous)) hashes.push(previous);
  }
  binding.owned[key] = value;
}

export async function recordHookRestore(
  index: ProjectIndex,
  transactionId: string,
  paths: ReadonlySet<string>,
  before?: ProjectIndex,
) {
  const reg = await registered(index, true);
  if (!reg?.packages.some((p) => p.enabled)) return;
  // 恢复优先，不执行规则。登记失效时只清缓存，后续同步仍会拒绝变化的包。
  const context = await loadHooks(index, "check").catch(() => undefined);
  for (const item of context?.rules ?? []) {
    const binding = reg.packages.find((b) => b.id === item.binding.id)!;
    for (const target of item.rule.writes) {
      if (!paths.has(target.path)) continue;
      try {
        // 恢复整份文件不等于授权接管文件中曾经存在的手写值。
        const key = targetId(target),
          value = digest(readTarget(index, target).value);
        if (before && digest(readTarget(before, target).value) === value) continue;
        if (binding.prior?.[key]?.includes(value)) rememberTarget(binding, key, value);
      } catch {
        /* 恢复的旧版本可能没有该目标，保留冲突保护。 */
      }
    }
  }
  reg.last = { transactionId, projectHash: index.projectHash, restored: true, ...(context ? { inputs: context.inputs } : {}) };
  for (const b of reg.packages) {
    b.cache = {};
    delete b.replay;
  }
  await saveRegistry(index, reg);
}
