import type { KnowledgeSnapshot } from "./pipeline.js";
import { canonicalJson, type JsonValue } from "@rwmod/schema";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

function ftsQuery(query: string): string {
  const terms = query.trim().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) throw new Error("查询不能为空");
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" AND ");
}

interface CountRow {
  readonly total: number;
}

interface JsonRow {
  readonly record_json: string;
}

interface SourceIdRow extends JsonRow {
  readonly source_id: string;
}

function pragmaValue(row: unknown, key: string): unknown {
  if (typeof row !== "object" || row === null) return undefined;
  return (row as Readonly<Record<string, unknown>>)[key];
}

interface Reader {
  database: DatabaseSync;
  [Symbol.dispose](): void;
  dataVersion: unknown;
  stamp: string;
  pages: Map<string, SearchResult>;
  users: number;
}

// Windows 读句柄会阻止原子替换。只在一次同步查询中持有它，命中同一文件时仍复用已校验的分页。
const readers = new Map<string, Reader>();
function openReader(path: string): Reader {
  let database: DatabaseSync | undefined;
  try {
    const file = statSync(path, { bigint: true });
    const stamp = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
    const previous = readers.get(path);
    if (previous?.stamp === stamp) {
      if (process.platform === "win32") {
        previous.database.open();
        return previous;
      }
      if (previous.database.prepare("PRAGMA data_version").get()?.["data_version"] === previous.dataVersion) return previous;
    }
    database = new DatabaseSync(path, { readOnly: true });
    database.exec("PRAGMA busy_timeout=5000");
    const quickCheck = database.prepare("PRAGMA quick_check").get();
    const applicationId = database.prepare("PRAGMA application_id").get();
    const userVersion = database.prepare("PRAGMA user_version").get();
    if (
      pragmaValue(quickCheck, "quick_check") !== "ok" ||
      pragmaValue(applicationId, "application_id") !== 1_381_453_135 ||
      pragmaValue(userVersion, "user_version") !== 2
    ) {
      throw new Error("数据库完整性或版本标识不匹配");
    }
    database.prepare("SELECT 1 FROM facts LIMIT 0").get();
    database.prepare("SELECT 1 FROM evidence LIMIT 0").get();
    database.prepare("SELECT 1 FROM sources LIMIT 0").get();
    database.prepare("SELECT 1 FROM conflicts LIMIT 0").get();
    const reader: Reader = {
      database, stamp, dataVersion: database.prepare("PRAGMA data_version").get()?.["data_version"],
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
    const db = reader.database;
    for (const table of ["sources", "facts", "evidence", "conflicts"] as const) {
      const rows = new Set(snapshot[table].map(row => canonicalJson(row as unknown as JsonValue)));
      for (const row of db.prepare("SELECT record_json FROM " + table).iterate()) {
        if (!rows.delete(String(row["record_json"]))) throw new Error("知识库索引与来源清单不符：" + table);
      }
      if (rows.size) throw new Error("知识库索引中缺少记录：" + table);
    }
    if (db.prepare("SELECT COUNT(*) AS n FROM fact_fts").get()?.["n"] !== snapshot.facts.length)
      throw new Error("知识库全文索引条目数不符");
  }

  search(
    query: string,
    options: { readonly limit?: number; readonly offset?: number; readonly status?: FactRecord["status"] } = {},
  ): SearchResult {
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    const match = ftsQuery(query);
    using reader = this.#reader();
    const { database, pages } = reader;
    const key = JSON.stringify([match, options.status, limit, offset]);
    const cached = pages.get(key);
    if (cached) return structuredClone(cached);
    const statusClause = options.status === undefined ? "" : " AND f.status = ?";
    const parameters = options.status === undefined ? [match] : [match, options.status];
    const count = database
      .prepare(
        `SELECT COUNT(*) AS total FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id WHERE fact_fts MATCH ?${statusClause}`,
      )
      .get(...parameters) as unknown as CountRow;
    const rows = database
      .prepare(
        `SELECT f.record_json FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id
         WHERE fact_fts MATCH ?${statusClause}
         ORDER BY bm25(fact_fts), f.spec_id LIMIT ? OFFSET ?`,
      )
      .all(...parameters, limit, offset) as unknown as readonly JsonRow[];
    const items = rows.map((row) => FactRecordSchema.parse(JSON.parse(row.record_json)));
    const total = Number(count.total);
    const hasMore = offset + items.length < total;
    const result = {
      total,
      count: items.length,
      offset,
      items,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
    };
    if (key.length <= 4096 && rows.reduce((size, row) => size + row.record_json.length, 0) <= 128 * 1024) {
      if (pages.size >= 32) pages.delete(pages.keys().next().value!);
      pages.set(key, structuredClone(result));
    }
    return result;
  }

  findFactsByIdentifiers(identifiers: readonly string[]): readonly FactRecord[] {
    using reader = this.#reader();
    const { database } = reader;
    const keys = [...new Set(identifiers.map((identifier) => identifier.toLocaleLowerCase("en")))];
    const facts: FactRecord[] = [];
    for (let offset = 0; offset < keys.length; offset += 500) {
      const batch = keys.slice(offset, offset + 500);
      const rows = database.prepare(`SELECT record_json FROM facts WHERE lower(original_identifier) IN (${batch.map(() => "?").join(",")}) ORDER BY spec_id`)
        .all(...batch) as unknown as readonly JsonRow[];
      facts.push(...rows.map((row) => FactRecordSchema.parse(JSON.parse(row.record_json))));
    }
    return facts;
  }

  getFact(specId: string): FactRecord | undefined {
    using reader = this.#reader();
    const row = reader.database.prepare("SELECT record_json FROM facts WHERE spec_id = ?").get(specId) as
      | JsonRow
      | undefined;
    return row === undefined ? undefined : FactRecordSchema.parse(JSON.parse(row.record_json));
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
    const clauses: string[] = [];
    const parameters: string[] = [];
    if (options.kind !== undefined) {
      clauses.push("kind = ?");
      parameters.push(options.kind);
    }
    if (options.redistribution !== undefined) {
      clauses.push("json_extract(record_json, '$.redistribution') = ?");
      parameters.push(options.redistribution);
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    using reader = this.#reader();
    const { database } = reader;
    const count = database
      .prepare(`SELECT COUNT(*) AS total FROM sources${where}`)
      .get(...parameters) as unknown as CountRow;
    const rows = database
      .prepare(`SELECT record_json FROM sources${where} ORDER BY source_id LIMIT ? OFFSET ?`)
      .all(...parameters, limit, offset) as unknown as readonly JsonRow[];
    const items = rows.map((row) => SourceRecordSchema.parse(JSON.parse(row.record_json)));
    const total = Number(count.total);
    const hasMore = offset + items.length < total;
    return {
      total,
      count: items.length,
      offset,
      items,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
    };
  }

  compareSources(
    specId: string,
    options: { readonly limit?: number; readonly offset?: number } = {},
  ): KnowledgeComparison {
    const limit = limitValue(options.limit);
    const offset = offsetValue(options.offset);
    const fact = this.getFact(specId);
    using reader = this.#reader();
    const { database } = reader;
    const count = database
      .prepare("SELECT COUNT(DISTINCT source_id) AS total FROM evidence WHERE fact_id = ?")
      .get(specId) as unknown as CountRow;
    const sourceRows = database
      .prepare(
        `SELECT s.source_id, s.record_json
         FROM sources s
         JOIN (SELECT DISTINCT source_id FROM evidence WHERE fact_id = ?) e ON e.source_id = s.source_id
         ORDER BY s.source_id LIMIT ? OFFSET ?`,
      )
      .all(specId, limit, offset) as unknown as readonly SourceIdRow[];
    const evidenceStatement = database.prepare(
      "SELECT record_json FROM evidence WHERE fact_id = ? AND source_id = ? ORDER BY evidence_id",
    );
    const items = sourceRows.map((row) => ({
      source: SourceRecordSchema.parse(JSON.parse(row.record_json)),
      evidence: (evidenceStatement.all(specId, row.source_id) as unknown as readonly JsonRow[]).map(
        (evidenceRow) => EvidenceRecordSchema.parse(JSON.parse(evidenceRow.record_json)),
      ),
    }));
    const conflictRows = database
      .prepare("SELECT record_json FROM conflicts WHERE fact_id = ? ORDER BY conflict_id")
      .all(specId) as unknown as readonly JsonRow[];
    const conflicts = conflictRows.map((row) => ConflictRecordSchema.parse(JSON.parse(row.record_json)));
    const total = Number(count.total);
    const hasMore = offset + items.length < total;
    return {
      found: fact !== undefined,
      specId,
      fact: fact ?? null,
      total,
      count: items.length,
      offset,
      items,
      conflicts,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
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
    const column = input.evidenceId === undefined ? "fact_id" : "evidence_id";
    const value = input.evidenceId ?? input.factId;
    if (value === undefined) throw new Error("必须提供 evidenceId 或 factId");
    using reader = this.#reader();
    const { database } = reader;
    const count = database
      .prepare(`SELECT COUNT(*) AS total FROM evidence WHERE ${column} = ?`)
      .get(value) as unknown as CountRow;
    const rows = database
      .prepare(`SELECT record_json FROM evidence WHERE ${column} = ? ORDER BY evidence_id LIMIT ? OFFSET ?`)
      .all(value, limit, offset) as unknown as readonly JsonRow[];
    const items = rows.map((row) => EvidenceRecordSchema.parse(JSON.parse(row.record_json)));
    const total = Number(count.total);
    const hasMore = offset + items.length < total;
    return {
      total,
      count: items.length,
      offset,
      items,
      hasMore,
      ...(hasMore ? { nextOffset: offset + items.length } : {}),
    };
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
