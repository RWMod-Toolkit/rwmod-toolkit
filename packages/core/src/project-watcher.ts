import { watch, type FSWatcher } from "node:fs";
import { opendir, realpath } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { loadProjectConfig } from "./config.js";
import { scanProject } from "./scan.js";
import type { ProjectIndex } from "./types.js";

const IGNORED_DIRECTORIES = new Set([".git", ".hg", ".svn", ".rwmod", ".release", ".codegraph", "node_modules"]);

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
  #refreshing = false;
  #rerun = false;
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
    if (this.#watching) return this.status();
    const root = await realpath(this.#projectRoot);
    this.#index = await loadProjectConfig(this.#configPath, { allowMissing: true });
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
      for (const directory of await directories(root)) {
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
    await this.#refresh();
    return this.status();
  }

  stop(): ProjectIndexWatcherStatus {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const handle of this.#handles.splice(0)) handle.close();
    this.#watching = false;
    this.#pending = false;
    this.#rerun = false;
    return this.status();
  }

  [Symbol.dispose](): void {
    this.stop();
  }

  #event(event: "rename" | "change", filename: string): void {
    const relativePath = filename.length === 0 ? "" : relative(this.#projectRoot, join(this.#projectRoot, filename));
    if (ignored(relativePath)) return;
    if (filename !== "" && this.#index !== undefined) {
      const absolute = resolve(this.#projectRoot, relativePath);
      const modRelative = relative(this.#index.root, absolute);
      const inMod = modRelative === "" || (!modRelative.startsWith("..") && !modRelative.startsWith("/"));
      const configChange = absolute === this.#configPath;
      if (!inMod && !configChange) return;
      const extensions = [...this.#index.config.configExtensions, ...this.#index.config.customExtensions, ...this.#index.config.assetExtensions];
      if (!configChange && event === "change" && !extensions.includes(extname(filename).toLocaleLowerCase("en"))) return;
    }
    this.#generation += 1;
    this.#eventCount += 1;
    this.#lastEventAt = new Date().toISOString();
    this.#pending = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#refresh();
    }, this.#options.debounceMs);
  }

  async #refresh(): Promise<void> {
    if (!this.#watching && this.#refreshCount > 0) return;
    if (this.#refreshing) {
      this.#rerun = true;
      return;
    }
    this.#refreshing = true;
    const generation = this.#generation;
    try {
      const index = await scanProject(this.#configPath, this.#index && "configFiles" in this.#index ? { baseline: this.#index } : {});
      if (!this.#watching) return;
      if (generation !== this.#generation) {
        if (this.#timer !== undefined) clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#rerun = true;
        return;
      }
      this.#index = index;
      await this.#options.onIndex?.(index);
      this.#refreshCount += 1;
      this.#lastRefreshAt = new Date().toISOString();
      this.#lastError = null;
      this.#pending = generation !== this.#generation;
    } catch (error) {
      this.#lastError = errorMessage(error);
      this.#options.onError?.(this.#lastError);
    } finally {
      this.#refreshing = false;
      if (this.#rerun) {
        this.#rerun = false;
        void this.#refresh();
      }
    }
  }
}
