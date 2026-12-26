import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  sha256,
  HookToolResultSchema,
  type HookToolResult,
  type HookRule,
} from "@rwmod/schema";
import { blocked, HookError, text } from "./hook-selectors.js";
import { digest, json, runtimePath, type InstalledRule } from "./hook-registry.js";
import { resolveWritableInsideRoot } from "./paths.js";

type Tool = Extract<HookRule["compute"], { op: "tool" }>;
async function runTool(root: string, item: InstalledRule, c: Tool, payload: string, timing: { prepareMs: number }, signal?: AbortSignal) {
  const start = performance.now();
  const { folder, binding } = item;
  const parent = await resolveWritableInsideRoot(root, ".rwmod/hooks-state/tmp");
  await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "run-"));
  try {
    // 运行本次核验的文件，避免清单校验后项目入口被并行替换。
    for (const dep of new Set([c.entry, ...c.dependencies])) {
      const bytes = await readFile(await resolveWritableInsideRoot(folder, dep));
      if (sha256(bytes) !== binding.executables["file:" + dep]) blocked("钩子程序在预演前发生变化：" + dep);
      const target = join(cwd, dep);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx", mode: 0o700 });
    }
    const executable = await runtimePath(cwd, c);
    if (c.interpreter && sha256(await readFile(executable)) !== binding.executables["runtime:" + c.interpreter])
      blocked("钩子解释器已更换");
    const args = c.interpreter ? [join(cwd, c.entry), ...c.args] : c.args;
    timing.prepareMs = Math.round(performance.now() - start);
    signal?.throwIfAborted();
    return await new Promise<HookToolResult>((resolve, reject) => {
      const win = process.platform === "win32";
      const system = process.env["SystemRoot"];
      const child = spawn(executable, args, {
        shell: false,
        cwd,
        windowsHide: true,
        detached: !win,
        env: { SystemRoot: system, TEMP: cwd, TMP: cwd, TMPDIR: cwd, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      });
      let size = 0,
        failure: string | undefined;
      const out: Buffer[] = [],
        err: Buffer[] = [];
      const stop = (why: string) => {
        if (failure) return;
        failure = why;
        // 孙进程可能继承输出管道，主程序退出后仍会阻止 close。
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        if (!win) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill();
          }
        } else if (system) {
          const kill = spawn(join(system, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          kill.on("error", () => child.kill());
          kill.on("exit", (code) => {
            if (code) child.kill();
          });
        } else child.kill();
      };
      const timeout = setTimeout(() => stop("运行超时"), c.timeoutMs);
      const abort = () => stop("运行取消");
      signal?.addEventListener("abort", abort, { once: true });
      for (const [stream, chunks] of [
        [child.stdout, out],
        [child.stderr, err],
      ] as const)
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) stop("输出超过 4 MiB");
          else chunks.push(chunk);
        });
      child.on("error", (e) => stop(e.message));
      child.stdin.on("error", (e) => stop(e.message));
      child.on("close", (code) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        try {
          if (failure || code !== 0) throw new Error(failure ?? "退出码 " + code);
          resolve(HookToolResultSchema.parse(JSON.parse(text(Buffer.concat(out)))));
        } catch (e) {
          reject(
            new HookError("RWMOD_HOOK_TOOL_FAILED", "钩子程序失败：" + String(e), {
              status: "failed",
              entry: c.entry,
              reason: failure === "运行超时" ? "timeout" : failure === "输出超过 4 MiB" ? "outputLimit"
                : failure ? "process" : code !== 0 ? "exit" : e instanceof SyntaxError ? "invalidJson" : "invalidResult",
              exitCode: code,
              inputBytes: Buffer.byteLength(payload),
              outputBytes: size,
              stderr: Buffer.concat(err).toString("utf8").slice(-2000),
            }),
          );
        }
      });
      child.stdin.end(payload);
    });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

function scalar(input: unknown): string {
  if (typeof input !== "string" && typeof input !== "number" && typeof input !== "boolean")
    blocked("计算需要单个文本、数值或布尔值");
  return String(input);
}
function list(input: unknown, field?: string): string[] {
  if (!Array.isArray(input)) return blocked("输入必须是集合");
  return input.map((item) => scalar(field && item !== null && typeof item === "object" ? item[field] : item));
}
function lookup(map: Record<string, string>, key: string) {
  if (!Object.hasOwn(map, key)) blocked("未登记映射：" + key);
  return map[key]!;
}
export async function calculate(
  root: string,
  item: InstalledRule,
  inputs: Record<string, unknown>,
  targets: Record<string, unknown>,
  sources: Record<string, unknown>,
  allowTools: boolean,
  timing: { prepareMs: number },
  signal?: AbortSignal,
): Promise<HookToolResult> {
  const { rule } = item;
  const c = rule.compute;
  if (c.op === "tool") {
    if (!allowTools) blocked("只读检查不执行本机程序，请使用已授权的同步预演", { ruleId: rule.id });
    // 出站对象由已校验的规则和内置选择器构造。只序列化一次，避免对大量集合逐字段重复解析。
    const payload = JSON.stringify({ apiVersion: 1, ruleId: rule.id, inputs, targets, sources });
    const result = await runTool(root, item, c, payload, timing, signal);
    if (rule.kind === "check" && result.edits.length) blocked("检查规则不得返回编辑");
    return result;
  }
  const v = inputs[c.input];
  let value: string;
  switch (c.op) {
    case "copy":
      value = scalar(v);
      if (
        /[\r\n]/u.test(value) &&
        rule.writes[0]?.ownership === "key" &&
        !c.prefix &&
        !c.suffix &&
        rule.reads.some((s) => s.as === c.input && s.mode === "raw" && !s.decode)
      ) {
        const raw = (sources[c.input] as { source: { rawValue: string } }).source.rawValue.trim();
        if (raw.startsWith('"""') && raw.endsWith('"""')) value = raw;
      }
      break;
    case "map":
      value = lookup(c.values, scalar(v));
      break;
    case "bucket": {
      if (typeof v !== "number" || !Number.isFinite(v)) blocked("分档需要有限数值");
      const i = c.upperInclusive.findIndex((n) => v <= n);
      value = c.values[i < 0 ? c.upperInclusive.length : i]!;
      break;
    }
    case "list": {
      const entries = list(v, c.field).map((key) => (c.values ? lookup(c.values, key) : key));
      value = (c.unique ? [...new Set(entries)] : entries).sort().join(c.separator);
      break;
    }
    case "assert": {
      const expected = c.other ? inputs[c.other] : c.test === "equals" ? c.expected : { test: c.test, min: c.min, max: c.max };
      let ok: boolean;
      if (c.test === "exists") ok = v != null && v !== "" && (!Array.isArray(v) || !!v.length);
      else if (c.test === "range") ok = typeof v === "number" && v >= (c.min ?? -Infinity) && v <= (c.max ?? Infinity);
      else if (c.test === "equals") ok = digest(v) === digest(c.other ? inputs[c.other] : c.expected);
      else {
        const entries = list(v, c.field);
        ok = new Set(entries).size === entries.length;
      }
      return {
        edits: [],
        diagnostics: ok
          ? []
          : [
              {
                code: "RWMOD_HOOK_ASSERT",
                severity: c.severity,
                message: c.message ?? "项目规则检查失败：" + c.test,
                location: json(rule.reads.find((r) => r.as === c.input)),
                expected: json(expected),
                actual: json(v),
              },
            ],
      };
    }
  }
  return { edits: [{ target: rule.writes[0]!.as, value: c.prefix + value + c.suffix }], diagnostics: [] };
}
