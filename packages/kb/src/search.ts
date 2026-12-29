import type { KnowledgeSnapshot } from "./pipeline.js";
import { knowledgeTables } from "./sqlite.js";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { kernel, type NativeKnowledge } from "@rwmod/parser";
import {
  ConflictRecordSchema,
  EvidenceRecordSchema,
  FactRecordSchema,
  SourceRecordSchema,
  type ConflictRecord,
  type EvidenceRecord,
  type FactRecord,
  type SourceRecord,
} from "@rwmod/schema";

export interface Pagination {
  readonly total: number;
  readonly count: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
}

export interface SearchResult extends Pagination {
  readonly items: readonly FactRecord[];
}

export interface EvidenceResult extends Pagination {
  readonly items: readonly EvidenceRecord[];
}

export interface SourceResult extends Pagination {
  readonly items: readonly SourceRecord[];
}

export interface ComparedKnowledgeSource {
  readonly source: SourceRecord;
  readonly evidence: readonly EvidenceRecord[];
}

export interface KnowledgeComparison extends Pagination {
  readonly found: boolean;
  readonly specId: string;
  readonly fact: FactRecord | null;
  readonly items: readonly ComparedKnowledgeSource[];
  readonly conflicts: readonly ConflictRecord[];
}

function limitValue(limit: number | undefined): number {
  const value = limit ?? 10;
  if (!Number.isInteger(value) || value < 1 || value > 50) throw new RangeError("limit 必须是 1 到 50 的整数");
  return value;
}

function offsetValue(offset: number | undefined): number {
  const value = offset ?? 0;
  if (!Number.isInteger(value) || value < 0) throw new RangeError("offset 必须是非负整数");
  return value;
}

interface Reader {
  database: NativeKnowledge;
  [Symbol.dispose](): void;
  dataVersion: number;
  stamp: string;
  pages: Map<string, SearchResult>;
  users: number;
}

// Windows 读句柄会阻止原子替换。只在一次同步查询中持有它，命中同一文件时仍复用已校验的分页。
const readers = new Map<string, Reader>();
function openReader(path: string): Reader {
  let database: NativeKnowledge | undefined;
  try {
    const file = statSync(path, { bigint: true });
    const stamp = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
    const previous = readers.get(path);
    if (previous?.stamp === stamp) {
      if (process.platform === "win32") {
        previous.database = new kernel.NativeKnowledge(path, false);
        return previous;
      }
      if (previous.database.version() === previous.dataVersion) return previous;
    }
    database = new kernel.NativeKnowledge(path, true);
    const reader: Reader = {
      database, stamp, dataVersion: database.version(),
      [Symbol.dispose]() { if (process.platform === "win32") this.database.close(); },
      pages: new Map<string, SearchResult>(), users: previous?.users ?? 0,
    };
    if (process.platform !== "win32") previous?.database.close();
    readers.set(path, reader);
    return reader;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // 构造失败时只需尽力释放句柄，原始错误更有诊断价值。
    }
    throw new Error(`知识索引无法打开或已损坏：${path}。请运行 rwmod kb build 重建。`, { cause: error });
  }
}

export class KnowledgeStore implements Disposable {
  readonly #path: string;
  #closed = false;

  constructor(path: string) {
    this.#path = resolve(path);
    using reader = openReader(this.#path);
    reader.users++;
  }

  #reader(): Reader {
    if (this.#closed) throw new Error("知识索引已关闭");
    return openReader(this.#path);
  }

  verifySnapshot(snapshot: KnowledgeSnapshot): void {
    using reader = this.#reader();
    const db = new DatabaseSync(this.#path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      for (const [table, expected] of knowledgeTables(snapshot)) {
        const rows = new Set(expected.map(row => JSON.stringify(row)));
        const columns = table === "fact_fts" ? "rowid, *" : "*";
        for (const row of db.prepare("SELECT " + columns + " FROM " + table).iterate()) {
          if (!rows.delete(JSON.stringify(Object.values(row)))) throw new Error("知识库索引与来源清单不符：" + table);
        }
        if (rows.size) throw new Error("知识库索引中缺少记录：" + table);
      }
    } finally { db.close(); }
  }

  search(
    query: string,
    options: { readonly limit?: number; readonly offset?: number; readonly status?: FactRecord["status"] } = {},
  ): SearchResult {
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    const key = JSON.stringify({ op: "search_knowledge", query, status: options.status, limit, offset });
    using reader = this.#reader();
    const cached = reader.pages.get(key);
    if (cached) return structuredClone(cached);
    const raw = reader.database.query(key);
    const result = JSON.parse(raw) as SearchResult;
    const page = { ...result, items: FactRecordSchema.array().parse(result.items) };
    if (key.length <= 4096 && raw.length <= 128 * 1024) {
      if (reader.pages.size >= 32) reader.pages.delete(reader.pages.keys().next().value!);
      reader.pages.set(key, structuredClone(page));
    }
    return page;
  }

  findFactsByIdentifiers(identifiers: readonly string[]): readonly FactRecord[] {
    using reader = this.#reader();
    return FactRecordSchema.array().parse(JSON.parse(reader.database.facts(identifiers)));
  }

  getFact(specId: string): FactRecord | undefined {
    using reader = this.#reader();
    const result = JSON.parse(reader.database.query(JSON.stringify({ op: "get_fact", specId }))) as { fact: unknown };
    return result.fact === null ? undefined : FactRecordSchema.parse(result.fact);
  }

  listSources(
    options: {
      readonly limit?: number;
      readonly offset?: number;
      readonly kind?: SourceRecord["kind"];
      readonly redistribution?: SourceRecord["redistribution"];
    } = {},
  ): SourceResult {
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    using reader = this.#reader();
    const raw = reader.database.query(JSON.stringify({
      op: "list_knowledge_sources", kind: options.kind, redistribution: options.redistribution, limit, offset,
    }));
    const result = JSON.parse(raw) as SourceResult;
    return { ...result, items: SourceRecordSchema.array().parse(result.items) };
  }

  compareSources(
    specId: string,
    options: { readonly limit?: number; readonly offset?: number } = {},
  ): KnowledgeComparison {
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    using reader = this.#reader();
    const raw = reader.database.query(JSON.stringify({ op: "compare_knowledge_sources", specId, limit, offset }));
    const result = JSON.parse(raw) as KnowledgeComparison;
    return {
      ...result,
      fact: FactRecordSchema.nullable().parse(result.fact),
      items: result.items.map(row => ({
        source: SourceRecordSchema.parse(row.source), evidence: EvidenceRecordSchema.array().parse(row.evidence),
      })),
      conflicts: ConflictRecordSchema.array().parse(result.conflicts),
    };
  }

  getEvidence(
    input: { readonly evidenceId?: string; readonly factId?: string },
    options: { readonly limit?: number; readonly offset?: number } = {},
  ): readonly EvidenceRecord[] {
    return this.getEvidencePage(input, options).items;
  }

  getEvidencePage(
    input: { readonly evidenceId?: string; readonly factId?: string },
    options: { readonly limit?: number; readonly offset?: number } = {},
  ): EvidenceResult {
    if (input.evidenceId === undefined && input.factId === undefined) {
      throw new Error("必须提供 evidenceId 或 factId");
    }
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    using reader = this.#reader();
    const raw = reader.database.query(JSON.stringify({
      op: "get_evidence", evidenceId: input.evidenceId, factId: input.factId, limit, offset,
    }));
    const result = JSON.parse(raw) as EvidenceResult;
    return { ...result, items: EvidenceRecordSchema.array().parse(result.items) };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const reader = readers.get(this.#path)!;
    if (--reader.users === 0) {
      readers.delete(this.#path);
      if (process.platform !== "win32") reader.database.close();
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
