import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative } from "node:path";
import { CliUsageError, optionValues, type ParsedArguments } from "./args.js";
import { parseRecipeMapping, normalizeRelativePath, resolveWritableInsideRoot } from "@rwmod/core";
import { canonicalJson, type JsonValue } from "@rwmod/schema";

export async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, "")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`JSON 文件格式无效：${path}`, { cause: error });
    throw error;
  }
}

export async function readRecipeMapping(args: ParsedArguments, id: string | undefined) {
  const files = optionValues(args, "recipe-map");
  if (!files.length) return undefined;
  if (!id || files.length !== 1) throw new CliUsageError("--recipe-map 只能为一个配方指定一份映射文件");
  return parseRecipeMapping(await readJson(files[0]!));
}

export async function writeCanonicalJson(path: string, value: unknown): Promise<void> {
  const json = JSON.parse(JSON.stringify(value)) as JsonValue;
  await writeArtifact(path, `${canonicalJson(json)}\n`);
}

export async function writeArtifact(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export async function resolveProjectArtifact(root: string, output: string, directory: string, extension: RegExp): Promise<string> {
  const path = normalizeRelativePath(isAbsolute(output) ? relative(root, output) : output);
  if (!path.startsWith(`${directory}/`) || !extension.test(path) || /[:]|[ .](?:\/|$)/u.test(path)) {
    throw new Error(`产物必须写入 ${directory}/ 且使用支持的扩展名：${output}`);
  }
  const target = await resolveWritableInsideRoot(root, path);
  try {
    if (!(await lstat(target)).isFile()) throw new Error(`产物目标必须是普通文件：${output}`);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  return target;
}
