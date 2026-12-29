import * as z from "zod/v4";
import {
  batchRwmodCodeGraph, paginateProjectItems, previewRecipe, queryProject, resolveEffective, scanInheritance, scanProject, scanProjectHash,
  type ProjectIndex, type RwmodCodeGraphRequest, type ScanReadOptions,
} from "@rwmod/core";
import { ensureOfficialKnowledgeDatabase, KnowledgeStore, searchPersonal, searchRecipes, type SearchResult } from "@rwmod/kb";

const term = z.string().trim().min(1).max(512);
const page = { limit: z.number().int().min(1).max(50).default(10), offset: z.number().int().min(0).default(0) };
const file = z.string().min(1).max(4096).refine(s => !/^(?:[a-z]:|[\\/])|\0|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(s), "仅允许模组内相对路径");
export const BatchRequests = z.array(z.discriminatedUnion("op", [
  z.object({ op: z.literal("query"), query: term, kind: term.optional(), limit: page.limit, full: z.boolean().default(false) }).strict(),
  z.object({ op: z.literal("read"), file: file.optional(), name: term.optional(),
    offset: z.number().int().positive().default(1), limit: z.number().int().min(1).max(2000).default(40) }).strict()
    .refine(r => r.name !== undefined || r.file !== undefined, "读取需提供 name 或 file"),
  z.object({ op: z.literal("summary") }).strict(),
  z.object({ op: z.literal("effective"), path: file, section: term, key: term.optional(), ...page }).strict(),
  z.object({ op: z.literal("references"), symbolId: term.optional(), target: term.optional(), path: file.optional(),
    direction: z.enum(["incoming", "outgoing", "both"]).default("both"), ...page, full: z.boolean().default(false) }).strict(),
  z.object({ op: z.literal("knowledge"), query: term, personal: z.boolean().optional(), ...page }).strict(),
  z.object({ op: z.literal("recipes"), query: term, ...page }).strict(),
  z.object({ op: z.literal("recipe"), id: z.string().trim().min(1).max(256), recipeMap: z.json().optional() }).strict(),
])).min(1).max(32);

export type BatchItems = z.infer<typeof BatchRequests>;

const ms = z.number().nonnegative();
const count = z.number().int().nonnegative();
export const BatchTimings = z.object({
  snapshotMs: ms, graphMs: ms, verifyMs: ms, resolveMs: ms, totalMs: ms,
  snapshotBytes: count, verifyBytes: count, reusedConfigs: count, reusedAssets: count, reusedIndex: z.boolean(),
}).strict();

interface BatchContext {
  readonly projectId: string;
  readonly hasIndex: boolean;
  index(options: ScanReadOptions): Promise<ProjectIndex>;
  search(query: string, options: { limit: number; offset: number }): SearchResult;
}

// 每批最多同步一次图、打开一次知识库、读取一份项目快照。结果始终匹配原请求顺序。
export async function readProjectBatch(project: string, requests: BatchItems, context?: BatchContext, signal?: AbortSignal, timings = false) {
  const started = performance.now();
  const graphItems: RwmodCodeGraphRequest[] = [];
  for (const r of requests) {
    if (r.op === "query") graphItems.push({ op: r.op, query: r.query, limit: r.limit, ...(r.kind && { kind: r.kind }) });
    if (r.op === "read") graphItems.push({ op: r.op, limit: r.limit, offset: r.offset,
      ...(r.file && { file: r.file }), ...(r.name && { name: r.name }) });
  }
  signal?.throwIfAborted();
  const effective = requests.some(r => r.op === "effective");
  const needIndex = (effective && context?.hasIndex) || requests.some(r => r.op === "summary" || r.op === "references" || r.op === "recipe");
  const metrics = { scans: 0, bytesRead: 0, reusedConfigs: 0, reusedAssets: 0 };
  const options = { ...(signal && { signal }), ...(timings && { metrics }) };
  const index = needIndex ? await (context ? context.index(options) : scanProject(project, options)) : undefined;
  const snapshot = index ?? (effective ? await scanInheritance(project, options) : undefined);
  if (context && snapshot && snapshot.config.projectId !== context.projectId) {
    throw new Error(`白名单 projectId ${context.projectId} 与项目配置中的 ${snapshot.config.projectId} 不一致`);
  }
  const snapshotBytes = metrics.bytesRead;
  const reusedIndex = !!index && metrics.scans === 0;
  const scanned = performance.now();
  signal?.throwIfAborted();
  const graph = graphItems.length ? await batchRwmodCodeGraph(project, graphItems) : undefined;
  const queried = performance.now();
  signal?.throwIfAborted();
  if (graph && snapshot && snapshot.projectHash !== await scanProjectHash(project, options)) {
    throw new Error("批量读取时项目已变化，请刷新索引后重试");
  }
  const verified = performance.now();
  let store: KnowledgeStore | undefined;
  try {
    if (!context && requests.some(r => r.op === "knowledge" && !r.personal)) store = new KnowledgeStore(await ensureOfficialKnowledgeDatabase());
    let cursor = 0;
    const results = requests.map(r => {
      signal?.throwIfAborted();
      switch (r.op) {
        case "query":
        case "read": {
          const item = graph!.results[cursor++]!;
          if (r.op !== "query" || r.full || item.op !== "query" || !Array.isArray(item.result)) return item;
          return { op: r.op, result: item.result.map(row => {
            if (!row || typeof row !== "object" || Array.isArray(row)) return row;
            const node = row["node"];
            if (!node || typeof node !== "object" || Array.isArray(node)) return row;
            const { id, kind, name, filePath, startLine, endLine } = node;
            return { node: { id, kind, name, filePath, startLine, endLine }, score: row["score"] };
          }) };
        }
        case "recipes": return { op: r.op, ...searchRecipes(r.query, r.limit, r.offset) };
        case "recipe": return { op: r.op, ...previewRecipe(index!, r.id, r.recipeMap) };
        case "knowledge": {
          if (r.personal) {
            const hits = searchPersonal(r.query, r.limit, r.offset);
            return { op: r.op, ...hits, items: hits.items.map(({ id, title, specIds, recipeIds }) => ({ id, title, specIds, recipeIds })) };
          }
          const options = { limit: r.limit, offset: r.offset };
          const found = (context ?? store!).search(r.query, options);
          return { op: r.op, ...found, items: found.items.map(({ specId, originalIdentifier, kind, status, valueType }) =>
            ({ specId, originalIdentifier, kind, status, valueType })) };
        }
        case "summary": return { op: r.op, ...queryProject(index!, { kind: "summary" }) };
        case "effective": {
          const resolved = resolveEffective(snapshot!, r.path, r.section);
          const values = resolved.properties.filter(p => r.key === undefined || p.key === r.key);
          const selected = paginateProjectItems(values, r);
          return { op: r.op, ...selected, items: selected.items.map(({ key, value, sourcePath, sourceSection, range }) =>
            ({ key, value, sourcePath, sourceSection, range })) };
        }
        case "references": {
          const found = queryProject(index!, { kind: "references", direction: r.direction, limit: r.limit, offset: r.offset,
            ...(r.symbolId && { symbolId: r.symbolId }), ...(r.target && { target: r.target }), ...(r.path && { path: r.path }) });
          if (r.full) return { op: r.op, ...found };
          const { items, ...pageInfo } = found;
          const files = new Map<string, typeof items[number][]>();
          for (const ref of items) {
            const group = files.get(ref.path) ?? [];
            group.push(ref);
            files.set(ref.path, group);
          }
          return { op: r.op, ...pageInfo, files: [...files].map(([path, refs]) => ({ path,
            items: refs.map(({ kind, section, propertyKey, target, consumerPath, valueRange, indirect }) =>
              ({ kind, section, propertyKey, target, consumerPath, valueRange, indirect })),
          })) };
        }
      }
    });
    const finished = performance.now();
    return { ...(snapshot && { projectHash: snapshot.projectHash }), ...(graph && { status: graph.status }), results,
      ...(timings && { timings: {
        snapshotMs: snapshot ? scanned - started : 0, graphMs: graph ? queried - scanned : 0,
        verifyMs: graph && snapshot ? verified - queried : 0, resolveMs: finished - verified, totalMs: finished - started,
        snapshotBytes, verifyBytes: metrics.bytesRead - snapshotBytes,
        reusedConfigs: metrics.reusedConfigs, reusedAssets: metrics.reusedAssets, reusedIndex,
      } }),
    };
  } finally { store?.close(); }
}
