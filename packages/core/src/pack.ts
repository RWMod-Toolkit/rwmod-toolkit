import { randomUUID } from "node:crypto";
import { mkdir, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import { parseRwmod } from "@rwmod/parser";
import { sha256, type ProjectConfig } from "@rwmod/schema";
import { zipSync, type Zippable } from "fflate";
import { loadProjectConfig } from "./config.js";
import { normalizeRelativePath, resolveWritableInsideRoot } from "./paths.js";
import { acquireProjectLock } from "./project-lock.js";

const EXCLUDED_DIRECTORIES = new Set(["node_modules"]);
const EXCLUDED_FILENAMES = new Set(["rwmod.config.json", "codegraph.json", "build.json"]);
const KNOWLEDGE_ONLY_EXTENSIONS = new Set([".xls", ".xlsx", ".xlsm", ".xlsb"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

export interface PackResult {
  readonly outputPath: string;
  readonly zipOutputPath: string;
  readonly rwmodOutputPath: string;
  readonly fileCount: number;
  readonly size: number;
  readonly contentHash: string;
  readonly entries: readonly string[];
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

export function isSimulatorRuntimeInput(path: string, directory: boolean): boolean {
  const lower = path.toLocaleLowerCase("en");
  const filename = lower.slice(lower.lastIndexOf("/") + 1);
  if (lower === "knowledge/local" || lower.startsWith("knowledge/local/")) return false;
  if (directory) return !filename.endsWith(".rwmod") && !filename.startsWith(".") && !EXCLUDED_DIRECTORIES.has(filename);
  const extension = extname(lower);
  return !lower.endsWith(".rwmod") && !lower.endsWith(".bak") && !lower.endsWith(".rwsim.json") &&
    !KNOWLEDGE_ONLY_EXTENSIONS.has(extension) && !MARKDOWN_EXTENSIONS.has(extension) && !EXCLUDED_FILENAMES.has(filename);
}

export function isConfigCandidatePath(config: ProjectConfig, path: string): boolean {
  const extension = extname(path).toLowerCase();
  return [...config.configExtensions, ...config.customExtensions].some(ext => ext.toLowerCase() === extension) &&
    includedByRules(path, config.packing.include, config.packing.exclude) &&
    path.split("/").slice(0, -1).every(part => isSimulatorRuntimeInput(part, true));
}

export function includedByRules(path: string, include: readonly string[], exclude: readonly string[]): boolean {
  return include.some((pattern) => matchesGlob(path, pattern)) && !exclude.some((pattern) => matchesGlob(path, pattern));
}

export async function collectPackFiles(
  root: string,
  include: readonly string[],
  exclude: readonly string[],
  outputPath?: string,
  signal?: AbortSignal,
  skippedArchives?: string[],
): Promise<readonly { readonly path: string; readonly absolutePath: string }[]> {
  const rootReal = await realpath(root);
  const outputAbsolute = outputPath === undefined ? undefined : resolve(outputPath).toLocaleLowerCase("en");
  const files: { path: string; absolutePath: string }[] = [];
  async function walk(directory: string): Promise<void> {
    signal?.throwIfAborted();
    const handle = await opendir(directory);
    const entries = [];
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      signal?.throwIfAborted();
      const absolutePath = join(directory, entry.name);
      const projectPath = relativePosix(rootReal, absolutePath);
      if (entry.isSymbolicLink()) continue;
      if (skippedArchives && entry.name.toLowerCase().endsWith(".rwmod") && !entry.name.startsWith(".")) skippedArchives.push(projectPath);
      if (skippedArchives && entry.isDirectory() && projectPath.toLowerCase() === ".release") {
        for await (const sub of await opendir(absolutePath)) {
          if (!sub.isDirectory() || sub.name.toLowerCase() !== "rwmod") continue;
          for await (const item of await opendir(join(absolutePath, sub.name))) {
            if (item.isFile() && item.name.toLowerCase().endsWith(".rwmod")) skippedArchives.push([projectPath, sub.name, item.name].join("/"));
          }
        }
      }
      if (entry.isDirectory()) {
        if (isSimulatorRuntimeInput(projectPath, true)) await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (absolutePath.toLocaleLowerCase("en") === outputAbsolute ||
        !isSimulatorRuntimeInput(projectPath, false) || !includedByRules(projectPath, include, exclude)) continue;
      files.push({ path: projectPath, absolutePath });
    }
  }
  await walk(rootReal);
  return files.sort((left, right) => left.path.localeCompare(right.path, "en"));
}

function fixedZipTimestamp(value: string): Date {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) throw new Error(`固定 ZIP 时间戳无效：${value}`);
  const year = timestamp.getUTCFullYear();
  if (year < 1980 || year > 2107) throw new Error("ZIP 固定时间戳年份必须位于 1980 到 2107");
  return timestamp;
}

async function readModTitle(root: string): Promise<string> {
  const path = join(root, "mod-info.txt");
  const document = parseRwmod(await readFile(path));
  if (document.issues.length > 0) throw new Error(`mod-info.txt 不是有效的 RWMod 配置：${path}`);
  const titles: string[] = [];
  for (const node of document.nodes) {
    if (
      node.kind === "property" &&
      node.section?.toLocaleLowerCase("en") === "mod" &&
      node.key.toLocaleLowerCase("en") === "title"
    ) {
      titles.push(node.value);
    }
  }
  if (titles.length !== 1) throw new Error("mod-info.txt 的 [mod] 必须且只能包含一个 title 键");
  const title = titles[0]!;
  if (
    title.length === 0 ||
    title.length > 249 ||
    title === "." ||
    title === ".." ||
    /[<>:"/\\|?*\u0000-\u001F]/u.test(title) ||
    /[ .]$/u.test(title) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(title)
  ) {
    throw new Error(`mod-info.txt 的 title 不能用作发布文件名：${JSON.stringify(title)}`);
  }
  return title;
}

async function writeArchive(path: string, archive: Uint8Array): Promise<void> {
  const temporary = `${path}.rwmod-tmp-${randomUUID()}`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, archive);
    await rm(path, { force: true });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function packProject(
  pathOrDirectory: string,
  outputPath?: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<PackResult> {
  const loaded = await loadProjectConfig(pathOrDirectory);
  const lock = await acquireProjectLock(loaded.root, "packProject");
  try {
  const title = await readModTitle(loaded.root);
  const zipOutputPath = await resolveWritableInsideRoot(loaded.root, `.release/zip/${title}.zip`);
  const rwmodOutputPath = await resolveWritableInsideRoot(loaded.root, `.release/rwmod/${title}.rwmod`);
  const testOutputRoot = await resolveWritableInsideRoot(loaded.root, ".release/test");
  await mkdir(testOutputRoot, { recursive: true });
  const requestedOutput = outputPath ?? loaded.config.packing.outputName;
  const relativeOutput = isAbsolute(requestedOutput)
    ? relative(testOutputRoot, resolve(requestedOutput))
    : requestedOutput;
  const normalizedOutput = normalizeRelativePath(relativeOutput);
  if (normalizedOutput === ".") throw new Error("打包输出不能是测试产物目录");
  const output = await resolveWritableInsideRoot(testOutputRoot, normalizedOutput);
  const entries = await collectPackFiles(
    loaded.root,
    loaded.config.packing.include,
    loaded.config.packing.exclude,
    output,
    options.signal,
  );
  const timestamp = fixedZipTimestamp(loaded.config.packing.fixedTimestamp);
  const input: Zippable = {};
  for (const entry of entries) {
    options.signal?.throwIfAborted();
    input[entry.path] = [await readFile(entry.absolutePath), { level: 9, mtime: timestamp }];
  }
  const archive = zipSync(input, { level: 9, mtime: timestamp });
  const outputs = new Map<string, string>();
  for (const path of [zipOutputPath, rwmodOutputPath, output]) {
    outputs.set(path.toLocaleLowerCase("en"), path);
  }
  await Promise.all([...outputs.values()].map((path) => writeArchive(path, archive)));
    return {
      outputPath: output,
      zipOutputPath,
      rwmodOutputPath,
      fileCount: entries.length,
      size: archive.length,
      contentHash: sha256(archive),
      entries: entries.map((entry) => entry.path),
    };
  } finally {
    await lock.release();
  }
}
