import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import {
  canonicalJson, sha256, SimulatorScenarioFragmentSchema, SimulatorScenarioIncludeSchema,
  type JsonValue, type SimulatorScenario,
} from "@rwmod/schema";
import { resolveWritableInsideRoot } from "./paths.js";

type Source = NonNullable<SimulatorScenario["stepSources"]>[number];
type Fragment = NonNullable<SimulatorScenario["fragments"]>[number];
type Fail = (code: string, message: string, details?: JsonValue) => never;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function include(value: unknown) {
  return record(value) && value["type"] === "include";
}

/** 片段在启动前展开。只有完整的 {"$param":"name"} 可替换，字符串不作插值。 */
export async function expandScenarioFragments(root: string, path: string, input: unknown, fail: Fail):
  Promise<{ input: unknown; stepSources?: Source[] }> {
  if (!record(input)) return { input };
  if ("stepSources" in input || "fragments" in input) fail("scenario_fragment_invalid", "步骤来源只能由片段展开生成");
  const original = input["steps"];
  if (!Array.isArray(original) || !original.some(include)) return { input };

  const steps: unknown[] = [];
  const stepSources: Source[] = [];
  const fragments: Fragment[] = [];
  const stack = new Set<string>();
  const cache = new Map<string, { steps: unknown[]; hash: string }>();
  const aliases = new Map<string, Source | null>();
  if (record(input["aliases"])) for (const key of Object.keys(input["aliases"])) aliases.set(key, null);

  function checkAliases(step: unknown, source: Source) {
    if (!record(step)) return;
    const alias = step["alias"];
    if ((step["type"] === "bindUnit" || step["type"] === "spawn") && typeof alias === "string") {
      if (aliases.has(alias)) fail("scenario_alias_conflict", "片段展开后重复声明单位别名 " + alias,
        { source, previous: aliases.get(alias) ?? null });
      aliases.set(alias, source);
    }
    for (const key of ["steps", "then", "else"]) {
      const children = step[key];
      if (Array.isArray(children)) for (const child of children) checkAliases(child, source);
    }
  }

  async function expand(file: string, items: unknown[], fragment?: number): Promise<void> {
    for (const [step, item] of items.entries()) {
      const source: Source = { path: file, step, fragment: fragment ?? null };
      const where = file + " steps/" + step + "，";
      if (steps.length >= 10_000 || step >= 10_000) fail("scenario_fragment_limit", where + "场景展开超过 10000 步", { source });
      if (!include(item)) {
        checkAliases(item, source);
        steps.push(item);
        stepSources.push(source);
        continue;
      }
      const parsed = SimulatorScenarioIncludeSchema.safeParse(item);
      if (!parsed.success) fail("scenario_fragment_invalid", where + parsed.error.issues[0]!.message, { source });
      const { params } = parsed.data;
      const child = posix.join(posix.dirname(file), parsed.data.path.replaceAll("\\", "/"));
      if (stack.has(child)) fail("scenario_fragment_cycle", where + "片段循环引用 " + child, { source, child });
      if (stack.size >= 16 || fragments.length >= 1_024) fail("scenario_fragment_limit", where + "片段嵌套最多 16 层、引用最多 1024 次", { source });
      let target = cache.get(child);
      if (!target) {
        let value: unknown;
        try {
          const absolute = await resolveWritableInsideRoot(root, child);
          value = JSON.parse((await readFile(absolute, "utf8")).replace(/^\uFEFF/u, ""));
        } catch (error) {
          fail("scenario_fragment_invalid", where + "无法读取片段 " + child,
            { source, child, reason: error instanceof SyntaxError ? "invalid_json" : "missing_or_unsafe_path" });
        }
        const checked = SimulatorScenarioFragmentSchema.safeParse(value);
        if (!checked.success) fail("scenario_fragment_invalid", where + child + "，" + checked.error.issues[0]!.message, { source, child });
        target = { steps: checked.data.steps, hash: sha256(canonicalJson(value as JsonValue)) };
        cache.set(child, target);
      }
      const id = fragments.push({ path: child, source, hash: target.hash, paramsHash: sha256(canonicalJson(params)) }) - 1;
      const unused = new Set(Object.keys(params));
      function substitute(value: unknown, index: number): unknown {
        if (Array.isArray(value)) return value.map(v => substitute(v, index));
        if (!record(value)) return value;
        if ("$param" in value) {
          const key = value["$param"];
          if (typeof key !== "string" || Object.keys(value).length !== 1 || !Object.hasOwn(params, key))
            fail("scenario_fragment_parameter", child + " steps/" + index + "，片段参数缺少或无效 " + String(key),
              { source: { path: child, step: index, fragment: id }, caller: source });
          unused.delete(key);
          return params[key];
        }
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, index)]));
      }
      const expanded = target.steps.map(substitute);
      if (unused.size) fail("scenario_fragment_parameter", where + "片段未使用参数 " + [...unused].join(", "), { source, child });
      stack.add(child);
      await expand(child, expanded, id);
      stack.delete(child);
    }
  }

  await expand(path, original);
  return { input: { ...input, steps, stepSources, fragments }, stepSources };
}
