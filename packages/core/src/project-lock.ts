import { mkdir, open, readFile, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveWritableInsideRoot } from "./paths.js";

/** 项目写入锁必须位于模组根内，避免多个工具实例交错写入或打包。 */
export const PROJECT_WRITE_LOCK_PATH = ".rwmod/locks/write.lock";

export interface ProjectLock {
  readonly path: string;
  readonly operation: string;
  release(): Promise<void>;
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

async function existingLockDetails(path: string): Promise<string> {
  try {
    const content = (await readFile(path, "utf8")).trim();
    return content.length === 0 ? "锁文件没有元数据" : content.slice(0, 512);
  } catch {
    return "锁文件无法读取，可能正在创建或已损坏";
  }
}

async function recoverStaleLock(path: string): Promise<void> {
  const claim = `${path}.recovery`;
  const handle = await open(claim, "wx", 0o600);
  try {
    let metadata: { pid?: number };
    try { metadata = JSON.parse(await readFile(path, "utf8")); }
    catch (error) { if (errorCode(error) === "ENOENT") return; throw error; }
    if (!Number.isSafeInteger(metadata.pid) || metadata.pid! < 1) throw new Error(`锁文件缺少可核验进程 ID：${path}`);
    try { process.kill(metadata.pid!, 0); }
    catch (error) {
      if (errorCode(error) !== "ESRCH") throw error;
      await rm(path, { force: true });
      return;
    }
    throw new Error(`项目写事务锁进程仍在运行：${metadata.pid}`);
  } finally {
    await handle.close();
    await rm(claim, { force: true });
  }
}

export async function acquireProjectLock(root: string, operation: string, options: { readonly recoverStale?: boolean } = {}): Promise<ProjectLock> {
  const lockPath = await resolveWritableInsideRoot(root, PROJECT_WRITE_LOCK_PATH);
  return acquireLockFile(lockPath, operation, options.recoverStale === true);
}

export async function acquireLockFile(lockPath: string, operation: string, recoverStale: boolean): Promise<ProjectLock> {
  await mkdir(dirname(lockPath), { recursive: true });

  let handle: FileHandle;
  try {
    // wx 是跨平台原子创建；已经存在时必须失败，不能猜测锁是否过期后删除。
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      if (recoverStale) {
        await recoverStaleLock(lockPath);
        return acquireLockFile(lockPath, operation, false);
      }
      const details = await existingLockDetails(lockPath);
      throw new Error(`项目写事务锁已被占用，拒绝并发操作：${operation}；锁文件：${lockPath}；${details}`);
    }
    throw error;
  }

  try {
    await handle.writeFile(`${JSON.stringify({
      pid: process.pid,
      operation,
      createdAt: new Date().toISOString(),
    })}\n`, "utf8");
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
    throw error;
  }

  let released = false;
  return {
    path: lockPath,
    operation,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      let closeError: unknown;
      try {
        await handle.close();
      } catch (error) {
        closeError = error;
      }
      try {
        await rm(lockPath, { force: true });
      } catch (error) {
        if (closeError === undefined) throw error;
      }
      if (closeError !== undefined) throw closeError;
    },
  };
}

/** 只串行化单条运行索引的修复、固定与清理，避免长批次占用项目写锁。 */
export async function lockSimulatorRun(directory: string, name: string) {
  if (!/^run-[^/\\:]+$/u.test(name)) throw new Error("无效运行名");
  return acquireLockFile(await resolveWritableInsideRoot(directory, name + ".lock"), "sim-run", true);
}

export async function withProjectLock<T>(
  root: string,
  operation: string,
  callback: () => Promise<T>,
): Promise<T> {
  const lock = await acquireProjectLock(root, operation);
  let callbackFailed = false;
  try {
    return await callback();
  } catch (error) {
    callbackFailed = true;
    throw error;
  } finally {
    try {
      await lock.release();
    } catch (error) {
      // 回调已有更具体的失败原因时保留它；否则不能静默留下未知锁状态。
      if (!callbackFailed) throw error;
    }
  }
}
