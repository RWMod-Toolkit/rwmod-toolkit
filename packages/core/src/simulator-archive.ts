import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Unzip } from "fflate";

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_PATH_BYTES = 4_096;

export interface SimulatorArchiveMetadata {
  readonly format: "rwmod" | "zip";
  readonly sourcePath: string;
  readonly runtimePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly fileCount: number;
  readonly uncompressedBytes: number;
}

function validateEntryName(name: string, seen: Set<string>): boolean {
  if (
    name.length === 0
    || name.includes("\0")
    || name.includes("\\")
    || name.startsWith("/")
    || /^[a-zA-Z]:/u.test(name)
    || Buffer.byteLength(name, "utf8") > MAX_PATH_BYTES
  ) {
    throw new Error(`归档条目路径无效：${name}`);
  }
  const directory = name.endsWith("/");
  const parts = name.split("/");
  if (directory) parts.pop();
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`归档条目路径越界或不规范：${name}`);
  }
  const key = parts.join("/").normalize("NFC").toLocaleLowerCase("en");
  if (seen.has(key)) throw new Error(`归档条目路径重复：${name}`);
  seen.add(key);
  return directory;
}

async function inspectArchive(path: string): Promise<Omit<SimulatorArchiveMetadata, "format" | "sourcePath" | "runtimePath">> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`模组归档不是普通文件：${path}`);
  if (info.size === 0 || info.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`模组归档大小必须在 1 到 ${MAX_ARCHIVE_BYTES} 字节之间：${path}`);
  }
  const hash = createHash("sha256");
  const seen = new Set<string>();
  let entryCount = 0;
  let fileCount = 0;
  let uncompressedBytes = 0;
  const unzip = new Unzip((file) => {
    entryCount += 1;
    if (entryCount > MAX_ENTRIES) throw new Error(`模组归档条目数超过 ${MAX_ENTRIES}`);
    const directory = validateEntryName(file.name, seen);
    if (file.size === undefined || file.originalSize === undefined) {
      throw new Error(`模组归档条目缺少可验证大小：${file.name}`);
    }
    if (![0, 8].includes(file.compression)) {
      throw new Error(`模组归档条目使用不支持的压缩方法：${file.name}`);
    }
    if (!Number.isSafeInteger(file.originalSize) || file.originalSize < 0 || file.originalSize > MAX_ENTRY_BYTES) {
      throw new Error(`模组归档条目解压大小超限：${file.name}`);
    }
    if (!directory) {
      if (uncompressedBytes > MAX_TOTAL_BYTES - file.originalSize) {
        throw new Error(`模组归档解压总量超过 ${MAX_TOTAL_BYTES} 字节`);
      }
      fileCount += 1;
      uncompressedBytes += file.originalSize;
    }
    file.ondata = () => undefined;
    file.terminate();
  });
  for await (const chunk of createReadStream(path)) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(data);
    unzip.push(data, false);
  }
  unzip.push(new Uint8Array(), true);
  if (fileCount === 0) throw new Error(`模组归档不包含普通文件：${path}`);
  return {
    sha256: hash.digest("hex"),
    sizeBytes: info.size,
    fileCount,
    uncompressedBytes,
  };
}

export async function prepareSimulatorArchive(
  input: string,
  localConfigPath: string,
): Promise<SimulatorArchiveMetadata> {
  const sourcePath = await realpath(resolve(input));
  const extension = extname(sourcePath).toLocaleLowerCase("en");
  if (extension !== ".rwmod" && extension !== ".zip") {
    throw new Error(`模组归档扩展名必须是 .rwmod 或 .zip：${input}`);
  }
  const inspected = await inspectArchive(sourcePath);
  if (extension === ".rwmod") {
    return { format: "rwmod", sourcePath, runtimePath: sourcePath, ...inspected };
  }

  const directory = join(dirname(resolve(localConfigPath)), "simulator-sources");
  const runtimePath = join(directory, `${inspected.sha256}.rwmod`);
  const temporaryPath = join(
    directory,
    `.${basename(runtimePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  await mkdir(directory, { recursive: true });
  try {
    await copyFile(sourcePath, temporaryPath);
    await rename(temporaryPath, runtimePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
  return { format: "zip", sourcePath, runtimePath, ...inspected };
}
