import { opendir, realpath } from "node:fs/promises";
import { extname, join, matchesGlob, relative, resolve } from "node:path";
import { kernel } from "@rwmod/parser";
import type { ProjectConfig } from "@rwmod/schema";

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

export const isSimulatorRuntimeInput = kernel.simulatorInput;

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

export async function packProject(pathOrDirectory: string, outputPath?: string,
  options: { readonly signal?: AbortSignal } = {}): Promise<PackResult> {
  options.signal?.throwIfAborted();
  return JSON.parse(kernel.packProject(pathOrDirectory, outputPath));
}
