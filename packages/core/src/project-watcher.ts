import { watch, type FSWatcher } from "node:fs";
import { opendir, realpath } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { loadProjectConfig } from "./config.js";
import { scanProject } from "./scan.js";
import type { ProjectIndex } from "./types.js";

const IGNORED_DIRECTORIES = new Set([".git", ".hg", ".svn", ".rwmod", ".release", ".codegraph", ".codegraph-rwmod", ".codegraph-rwmod-wsl", "node_modules"]);

export interface ProjectIndexWatcherStatus {
  readonly projectRoot: string;
  readonly watching: boolean;
  readonly pending: boolean;
  readonly eventCount: number;
  readonly refreshCount: number;
  readonly lastEventAt: string | null;
  readonly lastRefreshAt: string | null;
  readonly lastError: string | null;
}

export interface ProjectIndexWatcherOptions {
  readonly debounceMs?: number;
  readonly onIndex?: (index: ProjectIndex) => void | Promise<void>;
  readonly onInvalidate?: () => void;
  readonly onGraphChange?: () => void;
  readonly onError?: (message: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ignored(relativePath: string): boolean {
  return relativePath
    .replaceAll("\\", "/")
    .split("/")
    .some((part) => IGNORED_DIRECTORIES.has(part.toLocaleLowerCase("en")));
}

async function directories(root: string): Promise<readonly string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    result.push(directory);
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (!entry.isDirectory() || IGNORED_DIRECTORIES.has(entry.name.toLocaleLowerCase("en"))) continue;
      await visit(join(directory, entry.name));
    }
  }
  await visit(root);
  return result;
}

/**
 * 文件系统 watcher 只改变内存索引。CodeGraph 的持久化同步仍由其受控入口负责。
 */
export class ProjectIndexWatcher implements Disposable {
  readonly #configPath: string;
  readonly #projectRoot: string;
  readonly #options: Required<Pick<ProjectIndexWatcherOptions, "debounceMs">> & ProjectIndexWatcherOptions;
  readonly #handles: FSWatcher[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #watching = false;
  #pending = false;
  #starting: Promise<ProjectIndexWatcherStatus> | undefined;
  #refreshing: Promise<void> | undefined;
  #eventCount = 0;
  #refreshCount = 0;
  #lastEventAt: string | null = null;
  #lastRefreshAt: string | null = null;
  #lastError: string | null = null;
  #index: Pick<ProjectIndex, "root" | "config"> | ProjectIndex | undefined;
  #generation = 0;

  constructor(configPath: string, options: ProjectIndexWatcherOptions = {}) {
    this.#configPath = resolve(configPath);
    this.#projectRoot = dirname(this.#configPath);
    this.#options = { debounceMs: options.debounceMs ?? 150, ...options };
    if (!Number.isInteger(this.#options.debounceMs) || this.#options.debounceMs < 25 || this.#options.debounceMs > 10_000) {
      throw new Error("项目 watcher debounceMs 必须是 25..10000 的整数");
    }
  }

  status(): ProjectIndexWatcherStatus {
    return {
      projectRoot: this.#projectRoot,
      watching: this.#watching,
      pending: this.#pending,
      eventCount: this.#eventCount,
      refreshCount: this.#refreshCount,
      lastEventAt: this.#lastEventAt,
      lastRefreshAt: this.#lastRefreshAt,
      lastError: this.#lastError,
    };
  }

  async start(): Promise<ProjectIndexWatcherStatus> {
    if (this.#starting) return this.#starting;
    if (this.#watching) return this.status();
    const task = this.#start(++this.#generation);
    this.#starting = task;
    try { return await task; }
    finally { if (this.#starting === task) this.#starting = undefined; }
  }

  async #start(generation: number): Promise<ProjectIndexWatcherStatus> {
    const root = await realpath(this.#projectRoot);
    const loaded = await loadProjectConfig(this.#configPath, { allowMissing: true });
    if (generation !== this.#generation) return this.status();
    this.#index = loaded;
    try {
      const handle = watch(root, { recursive: true, persistent: false }, (event, filename) => {
        this.#event(event, filename === null ? "" : filename.toString());
      });
      handle.on("error", (error) => {
        this.#lastError = errorMessage(error);
      });
      this.#handles.push(handle);
    } catch {
      // Linux 等不支持 recursive watch 时，退回到逐目录监听。
      const fallback = await directories(root);
      if (generation !== this.#generation) return this.status();
      for (const directory of fallback) {
        const handle = watch(directory, { persistent: false }, (event, filename) => {
          this.#event(event, filename === null ? "" : relative(root, join(directory, filename.toString())));
        });
        handle.on("error", (error) => {
          this.#lastError = errorMessage(error);
        });
        this.#handles.push(handle);
      }
    }
    this.#watching = true;
    this.#pending = true;
    await this.flush();
    return this.status();
  }

  stop(): ProjectIndexWatcherStatus {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const handle of this.#handles.splice(0)) handle.close();
    this.#watching = false;
    this.#pending = false;
    this.#generation++;
    this.#starting = undefined;
    this.#index = undefined;
    return this.status();
  }

  [Symbol.dispose](): void {
    this.stop();
  }

  #event(event: "rename" | "change", filename: string): void {
    const relativePath = filename.length === 0 ? "" : relative(this.#projectRoot, join(this.#projectRoot, filename));
    if (!this.#watching) return;
    if (/^\.codegraph(?:-rwmod(?:-wsl)?)?(?:[\\/](?:codegraph\.db(?:-wal)?|rebuild\.pid|writer\.pid|codegraph\.lock))?$/iu.test(relativePath)) this.#options.onGraphChange?.();
    if (ignored(relativePath)) return;
    if (filename !== "" && this.#index !== undefined) {
      const absolute = resolve(this.#projectRoot, relativePath);
      const modRelative = relative(this.#index.root, absolute);
      const inMod = modRelative === "" || (!modRelative.startsWith("..") && !modRelative.startsWith("/"));
      const configChange = absolute === this.#configPath || /\.tmx$/iu.test(filename);
      if (!inMod && !configChange) return;
      const extensions = [...this.#index.config.configExtensions, ...this.#index.config.customExtensions, ...this.#index.config.assetExtensions];
      if (!configChange && event === "change" && !extensions.some(ext => ext.toLowerCase() === extname(filename).toLowerCase())) return;
    }
    this.#generation += 1;
    this.#options.onInvalidate?.();
    this.#eventCount += 1;
    this.#lastEventAt = new Date().toISOString();
    this.#pending = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, this.#options.debounceMs);
  }

  /** 读取方遇到尚在去抖的变更时复用同一刷新，不能返回上一代快照。 */
  async flush(): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    if (!this.#watching || !this.#pending) return;
    const task = this.#refresh();
    this.#refreshing = task;
    try { await task; }
    finally { if (this.#refreshing === task) this.#refreshing = undefined; }
  }

  async #refresh(): Promise<void> {
    while (this.#watching && this.#pending) {
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = undefined;
      const generation = this.#generation;
      try {
        const index = await scanProject(this.#configPath, this.#index && "configFiles" in this.#index ? { baseline: this.#index } : {});
        if (generation !== this.#generation) continue;
        await this.#options.onIndex?.(index);
        if (generation !== this.#generation) continue;
        this.#index = index;
        this.#refreshCount += 1;
        this.#lastRefreshAt = new Date().toISOString();
        this.#lastError = null;
        this.#pending = false;
      } catch (error) {
        if (generation !== this.#generation) continue;
        this.#lastError = errorMessage(error);
        this.#options.onError?.(this.#lastError);
        return;
      }
    }
  }
}
