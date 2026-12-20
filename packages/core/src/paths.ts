import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const PROTECTED_PATH_PREFIXES = [".rwmod/", ".git/", ".hg/", ".svn/"] as const;

export function normalizeRelativePath(input: string): string {
  if (input.includes("\0")) {
    throw new Error("路径不能包含空字符");
  }
  if (isAbsolute(input) || /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/u.test(input)) {
    throw new Error(`路径必须相对于模组根目录：${input}`);
  }

  const parts = input.replaceAll("\\", "/").split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (normalized.length === 0) {
        throw new Error(`路径越过模组根目录：${input}`);
      }
      normalized.pop();
      continue;
    }
    normalized.push(part);
  }
  if (normalized.length === 0) {
    return ".";
  }
  return normalized.join("/");
}

const PATH_KEY_CACHE = new Map<string, string>();
const MAX_PATH_KEY_CACHE = 16_384;

export function pathKey(path: string): string {
  const cached = PATH_KEY_CACHE.get(path);
  if (cached !== undefined) return cached;
  const computed = normalizeRelativePath(path).normalize("NFC").toLocaleLowerCase("en");
  if (PATH_KEY_CACHE.size >= MAX_PATH_KEY_CACHE) PATH_KEY_CACHE.clear();
  PATH_KEY_CACHE.set(path, computed);
  return computed;
}

export function normalizeMutableProjectPath(
  input: string,
  options: { readonly allowProjectConfig?: boolean } = {},
): string {
  const path = normalizeRelativePath(input);
  const lower = path.toLocaleLowerCase("en");
  if (
    path === "." ||
    lower.split("/").some(part => /^\.codegraph(?:-rwmod(?:-wsl)?)?$/u.test(part)) ||
    (lower === "rwmod.config.json" && options.allowProjectConfig !== true) ||
    PROTECTED_PATH_PREFIXES.some((prefix) => `${lower}/`.startsWith(prefix)) ||
    lower.endsWith(".bak")
  ) {
    throw new Error(`不能写入受保护路径：${input}`);
  }
  return path;
}

function isInside(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath));
}

async function nearestExistingPath(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code !== "ENOENT") {
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) {
        throw new Error(`找不到可验证的现有父目录：${path}`);
      }
      current = parent;
    }
  }
}

export async function resolveInsideRoot(
  root: string,
  relativePath: string,
  options: { readonly allowMissing?: boolean } = {},
): Promise<string> {
  const normalized = normalizeRelativePath(relativePath);
  const rootReal = await realpath(root);
  const candidate = resolve(rootReal, normalized === "." ? "" : normalized);
  if (!isInside(rootReal, candidate)) {
    throw new Error(`路径越过模组根目录：${relativePath}`);
  }

  try {
    const candidateReal = await realpath(candidate);
    if (!isInside(rootReal, candidateReal)) {
      throw new Error(`符号链接指向模组根目录之外：${relativePath}`);
    }
    return candidateReal;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT" || options.allowMissing !== true) {
      throw error;
    }
    const existingParent = await nearestExistingPath(dirname(candidate));
    const parentReal = await realpath(existingParent);
    if (!isInside(rootReal, parentReal)) {
      throw new Error(`目标父目录经符号链接越过模组根目录：${relativePath}`);
    }
    return candidate;
  }
}

export async function resolveWritableInsideRoot(root: string, relativePath: string): Promise<string> {
  const normalized = normalizeRelativePath(relativePath);
  const rootReal = await realpath(root);
  const parts = normalized === "." ? [] : normalized.split("/");
  let current = rootReal;
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`可写路径不能经过符号链接：${relativePath}`);
      }
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code === "ENOENT") break;
      throw error;
    }
  }
  if (!isInside(rootReal, current)) {
    throw new Error(`路径越过模组根目录：${relativePath}`);
  }
  return resolve(rootReal, normalized === "." ? "" : normalized);
}
