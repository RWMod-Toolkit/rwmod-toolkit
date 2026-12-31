const BOOLEAN_OPTIONS = new Set([
  "json",
  "publication",
  "personal",
  "no-routes",
  "include-external",
  "timing",
  "visual",
  "duplicates",
  "details",
  "preview-only",
  "apply",
  "trust-tool",
  "full-plan",
  "sections-only",
  "include-frames",
  "include-image",
  "hide-decals",
  "sheet",
  "save-palette",
  "onion",
  "diff",
  "compact",
  "summary",
  "brief",
  "prewarm",
  "changes-only",
  "thumbnail",
  "replace-palette",
  "alpha",
  "include-specs",
  "include-sources",
  "include-document",
  "include-catalog",
  "include-references",
  "dry-run",
  "force",
  "all",
  "full",
  "start-paused",
  "death",
  "html",
  "record",
  "wait",
  "rendered",
  "cancel",
  "unsafe-dev",
  "measure-engine-ticks",
  "history",
  "compare-current",
  "progress",
  "changed-paths",
  "timings",
  "values-only",
  "compare-created",
  "simulate",
  "accelerate",
  "water",
  "open",
  "flip-horizontal",
  "flip-vertical",
  "reverse",
  "reject-unknown",
  "schema",
  "fields",
  "help",
]);

export class CliUsageError extends Error {
  readonly code = "RWMOD_CLI_USAGE";
}

export interface ParsedArguments {
  readonly positionals: readonly string[];
  readonly options: ReadonlyMap<string, readonly string[]>;
  readonly flags: ReadonlySet<string>;
}

export function parseArguments(arguments_: readonly string[]): ParsedArguments {
  const positionals: string[] = [];
  const options = new Map<string, string[]>();
  const flags = new Set<string>();
  let optionsEnded = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === undefined) continue;
    if (optionsEnded || !argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    if (argument === "--") {
      optionsEnded = true;
      continue;
    }
    const separator = argument.indexOf("=");
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (name.length === 0) throw new CliUsageError("选项名称不能为空");
    if (separator >= 0) {
      const value = argument.slice(separator + 1);
      options.set(name, [...(options.get(name) ?? []), value]);
      continue;
    }
    if (BOOLEAN_OPTIONS.has(name)) {
      flags.add(name);
      continue;
    }
    const value = arguments_[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CliUsageError(`--${name} 缺少参数`);
    }
    options.set(name, [...(options.get(name) ?? []), value]);
    index += 1;
  }
  return { positionals, options, flags };
}

export function option(arguments_: ParsedArguments, name: string): string | undefined {
  return arguments_.options.get(name)?.at(-1);
}

export function optionValues(arguments_: ParsedArguments, name: string): readonly string[] {
  return arguments_.options.get(name) ?? [];
}

export function requiredOption(arguments_: ParsedArguments, name: string): string {
  const value = option(arguments_, name);
  if (value === undefined || value.length === 0) throw new CliUsageError(`必须提供 --${name}`);
  return value;
}

export function integerOption(
  arguments_: ParsedArguments,
  name: string,
  fallback: number,
  range: { readonly min: number; readonly max: number },
): number {
  const raw = option(arguments_, name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new CliUsageError(`--${name} 必须是 ${range.min} 到 ${range.max} 的整数`);
  }
  return value;
}

export function numberOption(
  arguments_: ParsedArguments,
  name: string,
  fallback: number,
  range: { readonly min: number; readonly max: number },
): number {
  const raw = option(arguments_, name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < range.min || value > range.max) {
    throw new CliUsageError(`--${name} 必须是 ${range.min} 到 ${range.max} 的有限数值`);
  }
  return value;
}

export function assertNoUnknownOptions(
  arguments_: ParsedArguments,
  allowedOptions: readonly string[],
  allowedFlags: readonly string[] = [],
): void {
  const allowed = new Set(allowedOptions);
  for (const name of arguments_.options.keys()) {
    if (!allowed.has(name)) throw new CliUsageError(`未知选项：--${name}`);
  }
  const flags = new Set(["json", ...allowedFlags]);
  for (const name of arguments_.flags) {
    if (!flags.has(name)) throw new CliUsageError(`未知标志：--${name}`);
  }
}
