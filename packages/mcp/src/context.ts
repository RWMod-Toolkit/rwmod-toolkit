import { readProjectBatch, type BatchItems } from "./batch.js";
import {
  applyChangePlan as applyProjectChangePlan,
  assertVisualAgentActive,
  diffProjectIndexes,
  getRwmodCodeGraphStatus as getProjectCodeGraphStatus,
  pathKey,
  prepareChangePlan,
  queryRwmodCodeGraph,
  readRwmodCodeGraph,
  produceGraphBridgeEvidence,
  queryWorkspaceReferences,
  scanProject,
  ProjectIndexWatcher,
  type ProjectIndexWatcherStatus,
  type ApplyChangeResult,
  type CreateChangePlanInput,
  type ProjectIndex,
  type RwmodCodeGraphStatus,
  type ScanReadOptions,
} from "@rwmod/core";
import {
  KnowledgeStore,
  type EvidenceResult,
  type KnowledgeComparison,
  type SearchResult,
  type SourceResult,
} from "@rwmod/kb";
import type { ChangePlan, EvidenceRecord, FactRecord, SourceRecord } from "@rwmod/schema";
import type { ResolvedMcpConfig, ResolvedMcpProject } from "./config.js";

function abortError(): DOMException {
  return new DOMException("操作已取消", "AbortError");
}

async function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) throw signal.reason ?? abortError();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason ?? abortError());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export class RwmodMcpContext implements Disposable {
  readonly #config: ResolvedMcpConfig;
  readonly #projects: ReadonlyMap<string, ResolvedMcpProject>;
  readonly #indexes = new Map<string, ProjectIndex>();
  readonly #indexEpochs = new Map<string, number>();
  readonly #pendingIndexes = new Map<string, Promise<ProjectIndex>>();
  readonly #codeGraphStatuses = new Map<string, RwmodCodeGraphStatus>();
  readonly #pendingStatuses = new Map<string, Promise<RwmodCodeGraphStatus>>();
  readonly #watchers = new Map<string, ProjectIndexWatcher>();
  #knowledgeStore: KnowledgeStore | undefined;
  #closed = false;

  constructor(config: ResolvedMcpConfig) {
    this.#config = config;
    this.#projects = new Map(config.projects.map((project) => [project.projectId, project]));
  }

  get projectIds(): readonly string[] {
    return [...this.#projects.keys()].sort((left, right) => left.localeCompare(right, "en"));
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("MCP 上下文已经关闭");
  }

  #project(projectId: string): ResolvedMcpProject {
    this.#assertOpen();
    const project = this.#projects.get(projectId);
    if (project === undefined) {
      throw new Error(`projectId 不在 MCP 白名单中：${projectId}`);
    }
    return project;
  }

  #knowledge(): KnowledgeStore {
    this.#assertOpen();
    this.#knowledgeStore ??= new KnowledgeStore(this.#config.knowledgeDatabase);
    return this.#knowledgeStore;
  }

  searchKnowledge(
    query: string,
    options: { readonly limit?: number; readonly offset?: number; readonly status?: FactRecord["status"] },
  ): SearchResult {
    return this.#knowledge().search(query, options);
  }

  getFact(specId: string): FactRecord | undefined {
    return this.#knowledge().getFact(specId);
  }

  getEvidencePage(
    input: { readonly evidenceId?: string; readonly factId?: string },
    options: { readonly limit?: number; readonly offset?: number },
  ): EvidenceResult {
    return this.#knowledge().getEvidencePage(input, options);
  }

  listKnowledgeSources(
    options: {
      readonly limit?: number;
      readonly offset?: number;
      readonly kind?: SourceRecord["kind"];
      readonly redistribution?: SourceRecord["redistribution"];
    },
  ): SourceResult {
    return this.#knowledge().listSources(options);
  }

  compareKnowledgeSources(
    specId: string,
    options: { readonly limit?: number; readonly offset?: number },
  ): KnowledgeComparison {
    return this.#knowledge().compareSources(specId, options);
  }

  #invalidate(projectId: string) {
    this.#indexEpochs.set(projectId, (this.#indexEpochs.get(projectId) ?? 0) + 1);
    this.#pendingIndexes.delete(projectId);
    this.#indexes.delete(projectId);
    this.#invalidateGraph(projectId);
  }

  #invalidateGraph(projectId: string) {
    this.#pendingStatuses.delete(projectId);
    this.#codeGraphStatuses.delete(projectId);
  }

  async warmCodeGraphCapabilities(): Promise<void> {
    await Promise.all(this.projectIds.map(async (projectId) => {
      await this.getCodeGraphStatus(projectId, { refresh: true });
    }));
  }

  async getCodeGraphStatus(
    projectId: string,
    options: { readonly refresh?: boolean } = {},
  ): Promise<RwmodCodeGraphStatus> {
    const project = this.#project(projectId);
    const watcher = this.#watchers.get(projectId)?.status();
    if (!options.refresh && watcher?.watching && !watcher.pending && !watcher.lastError) {
      const cached = this.#codeGraphStatuses.get(projectId);
      if (cached !== undefined) return cached;
    }
    const inFlight = this.#pendingStatuses.get(projectId);
    if (inFlight && !options.refresh) return inFlight;
    const task = getProjectCodeGraphStatus(project.configPath);
    this.#pendingStatuses.set(projectId, task);
    try {
      const status = await task;
      this.#assertOpen();
      if (this.#pendingStatuses.get(projectId) === task) this.#codeGraphStatuses.set(projectId, status);
      return status;
    } finally {
      if (this.#pendingStatuses.get(projectId) === task) this.#pendingStatuses.delete(projectId);
    }
  }

  async projectBatch(projectId: string, requests: BatchItems, signal?: AbortSignal, timings = false) {
    const project = this.#project(projectId);
    const batch = await readProjectBatch(project.configPath, requests, {
      projectId,
      hasIndex: this.#indexes.has(projectId) || this.#pendingIndexes.has(projectId) || this.#watchers.has(projectId),
      index: options => this.getProjectIndex(projectId, options),
      search: (query, options) => this.searchKnowledge(query, options),
    }, signal, timings);
    this.#assertOpen();
    if (batch.status) this.#invalidateGraph(projectId);
    return batch;
  }

  async queryCodeGraph(
    projectId: string,
    query: string,
    options: { readonly limit?: number; readonly kind?: string } = {},
  ): ReturnType<typeof queryRwmodCodeGraph> {
    const project = this.#project(projectId);
    const result = await queryRwmodCodeGraph(project.configPath, query, options);
    this.#invalidateGraph(projectId);
    return result;
  }

  async readCodeGraph(
    projectId: string,
    input: { readonly name?: string; readonly file?: string; readonly offset?: number; readonly limit?: number },
  ): ReturnType<typeof readRwmodCodeGraph> {
    const project = this.#project(projectId);
    const result = await readRwmodCodeGraph(project.configPath, input);
    this.#invalidateGraph(projectId);
    return result;
  }

  async startConfiguredWatchers(): Promise<readonly ProjectIndexWatcherStatus[]> {
    if (this.#config.watcher?.enabled !== true) return [];
    return Promise.all(this.projectIds.map((projectId) => this.watchProject(projectId, "start")));
  }

  async watchProject(
    projectId: string,
    action: "start" | "stop" | "status",
  ): Promise<ProjectIndexWatcherStatus> {
    const project = this.#project(projectId);
    let watcher = this.#watchers.get(projectId);
    if (watcher === undefined && action !== "start") {
      return new ProjectIndexWatcher(project.configPath, {
        debounceMs: this.#config.watcher?.debounceMs ?? 150,
      }).status();
    }
    if (watcher === undefined) {
      watcher = new ProjectIndexWatcher(project.configPath, {
        debounceMs: this.#config.watcher?.debounceMs ?? 150,
        onInvalidate: () => this.#invalidate(projectId),
        onGraphChange: () => this.#invalidateGraph(projectId),
        onIndex: (index) => {
          if (index.config.projectId !== projectId) {
            throw new Error(`watcher projectId 与索引不一致：${projectId}`);
          }
          this.#invalidate(projectId);
          this.#indexes.set(projectId, index);
        },
      });
      this.#watchers.set(projectId, watcher);
    }
    if (action === "start") return watcher.start();
    if (action === "stop") {
      const result = watcher.stop();
      this.#watchers.delete(projectId);
      this.#invalidate(projectId);
      return result;
    }
    return watcher.status();
  }

  async queryExternalReferences(
    sourceProjectId: string | undefined,
    options: {
      readonly projectIds?: readonly string[];
      readonly target?: string;
      readonly referenceKind?: import("@rwmod/core").ProjectReferenceKind;
      readonly status?: import("@rwmod/core").WorkspaceReferenceStatus;
      readonly limit?: number;
      readonly offset?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ReturnType<typeof queryWorkspaceReferences>> {
    const ids = [...new Set(options.projectIds ?? this.projectIds)];
    if (sourceProjectId !== undefined && !ids.includes(sourceProjectId)) ids.push(sourceProjectId);
    const indexes = await Promise.all(ids.map((projectId) => this.getProjectIndex(projectId, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })));
    return queryWorkspaceReferences(indexes, {
      ...(sourceProjectId === undefined ? {} : { sourceProjectId }),
      ...(options.target === undefined ? {} : { target: options.target }),
      ...(options.referenceKind === undefined ? {} : { referenceKind: options.referenceKind }),
      ...(options.status === undefined ? {} : { status: options.status }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.offset === undefined ? {} : { offset: options.offset }),
    });
  }

  async produceGraphBridge(
    projectId: string,
    query: string,
    options: {
      readonly specId?: string;
      readonly specIds?: Readonly<Record<string, string>>;
      readonly originalKey?: string;
      readonly limit?: number;
      readonly kind?: string;
    } = {},
  ): ReturnType<typeof produceGraphBridgeEvidence> {
    const project = this.#project(projectId);
    const result = await produceGraphBridgeEvidence(project.configPath, query, options);
    this.#invalidateGraph(projectId);
    return result;
  }

  async createChangePlan(
    projectId: string,
    input: CreateChangePlanInput,
    signal?: AbortSignal,
    snapshot?: ProjectIndex,
  ): Promise<ChangePlan> {
    this.#project(projectId);
    signal?.throwIfAborted();
    if (snapshot && this.#indexes.get(projectId) !== snapshot) throw new Error("项目快照已刷新，请重新生成计划");
    const index = snapshot ?? await this.getProjectIndex(projectId, {
      refresh: true,
      ...(signal === undefined ? {} : { signal }),
    });
    await assertVisualAgentActive(index.root);
    return prepareChangePlan(index, input, signal === undefined ? {} : { signal });
  }

  async applyChangePlan(projectId: string, plan: ChangePlan, authorizedPlanHash?: string): Promise<ApplyChangeResult> {
    const project = this.#project(projectId);
    try {
      return await applyProjectChangePlan(project.configPath, plan, { actor: "agent", ...(authorizedPlanHash === undefined ? {} : { authorizedPlanHash }) });
    } finally {
      this.#invalidate(projectId);
    }
  }

  async getProjectIndex(
    projectId: string,
    options: ScanReadOptions & { readonly refresh?: boolean } = {},
  ): Promise<ProjectIndex> {
    const project = this.#project(projectId);
    options.signal?.throwIfAborted();
    const watcher = this.#watchers.get(projectId);
    if (watcher?.status().pending) {
      await waitWithSignal(watcher.flush(), options.signal);
      this.#assertOpen();
      const status = watcher.status();
      if (status.pending && status.lastError) throw new Error(status.lastError);
    }
    if (!options.refresh && watcher?.status().watching && !watcher.status().lastError && !this.#pendingIndexes.has(projectId)) {
      const cached = this.#indexes.get(projectId);
      if (cached !== undefined) return cached;
    }

    let pending = this.#pendingIndexes.get(projectId);
    if (pending === undefined) {
      const epoch = this.#indexEpochs.get(projectId) ?? 0;
      const baseline = this.#indexes.get(projectId);
      // 扫描可由并发请求共享，各自的取消信号只中止等待。
      const shared = options.metrics ? { metrics: options.metrics } : {};
      pending = scanProject(project.configPath, { ...shared, ...(baseline && { baseline }) }).then((index) => {
        if (index.config.projectId !== projectId) {
          throw new Error(
            `白名单 projectId ${projectId} 与项目配置中的 ${index.config.projectId} 不一致`,
          );
        }
        this.#assertOpen();
        if ((this.#indexEpochs.get(projectId) ?? 0) !== epoch) {
          return this.#indexes.get(projectId) ?? this.getProjectIndex(projectId, shared);
        }
        this.#indexes.set(projectId, index);
        return index;
      });
      this.#pendingIndexes.set(projectId, pending);
      void pending.finally(() => {
        if (this.#pendingIndexes.get(projectId) === pending) this.#pendingIndexes.delete(projectId);
      }).catch(() => undefined);
    }
    return waitWithSignal(pending, options.signal);
  }

  async refreshProjectIndex(projectId: string, signal?: AbortSignal): Promise<ProjectIndex> {
    return this.getProjectIndex(projectId, {
      refresh: true,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async diffProjects(
    beforeProjectId: string,
    afterProjectId: string,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof diffProjectIndexes>> {
    const [before, after] = await Promise.all([
      this.getProjectIndex(beforeProjectId, { refresh: true, ...(signal === undefined ? {} : { signal }) }),
      this.getProjectIndex(afterProjectId, { refresh: true, ...(signal === undefined ? {} : { signal }) }),
    ]);
    return diffProjectIndexes(before, after);
  }

  hasIndexedPath(index: ProjectIndex, path: string): boolean {
    const key = pathKey(path);
    return (
      index.configFiles.some((file) => pathKey(file.path) === key) ||
      index.assets.some((asset) => pathKey(asset.path) === key)
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#knowledgeStore?.close();
    this.#knowledgeStore = undefined;
    this.#indexes.clear();
    this.#indexEpochs.clear();
    this.#pendingIndexes.clear();
    this.#codeGraphStatuses.clear();
    this.#pendingStatuses.clear();
    for (const watcher of this.#watchers.values()) watcher.stop();
    this.#watchers.clear();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

export type { EvidenceRecord };
