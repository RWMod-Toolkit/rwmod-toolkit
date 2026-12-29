import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, type JsonValue } from "@rwmod/schema";
import type { KnowledgeSnapshot } from "./pipeline.js";

function recordJson(value: unknown): string {
  return canonicalJson(JSON.parse(JSON.stringify(value)) as JsonValue);
}

function uniqueIds(values: readonly string[], label: string): Set<string> {
  const ids = new Set<string>();
  for (const value of values) {
    if (ids.has(value)) throw new Error(`知识快照无效：${label} ID 重复：${value}`);
    ids.add(value);
  }
  return ids;
}

function assertReference(ids: ReadonlySet<string>, value: string, message: string): void {
  if (!ids.has(value)) throw new Error(`知识快照无效：${message}：${value}`);
}

function validateSnapshot(snapshot: KnowledgeSnapshot): void {
  const sourceIds = uniqueIds(snapshot.sources.map((item) => item.sourceId), "来源");
  const factIds = uniqueIds(snapshot.facts.map((item) => item.specId), "事实");
  const evidenceIds = uniqueIds(snapshot.evidence.map((item) => item.evidenceId), "证据");
  const conflictIds = uniqueIds(snapshot.conflicts.map((item) => item.conflictId), "冲突");
  const reviewIds = uniqueIds(snapshot.reviews.map((item) => item.decisionId), "审核决定");

  for (const fact of snapshot.facts) {
    for (const sourceId of fact.sourceIds) assertReference(sourceIds, sourceId, "事实引用不存在的来源");
    for (const evidenceId of fact.evidenceIds) {
      assertReference(evidenceIds, evidenceId, "事实引用不存在的证据");
    }
    for (const conflictId of fact.conflictIds) {
      assertReference(conflictIds, conflictId, "事实引用不存在的冲突");
    }
    if (fact.reviewDecisionId !== undefined) {
      assertReference(reviewIds, fact.reviewDecisionId, "事实引用不存在的审核决定");
    }
  }
  for (const evidence of snapshot.evidence) {
    assertReference(factIds, evidence.factId, "证据引用不存在的事实");
    assertReference(sourceIds, evidence.sourceId, "证据引用不存在的来源");
  }
  for (const conflict of snapshot.conflicts) {
    assertReference(factIds, conflict.factId, "冲突引用不存在的事实");
    assertReference(evidenceIds, conflict.leftEvidenceId, "冲突引用不存在的左侧证据");
    assertReference(evidenceIds, conflict.rightEvidenceId, "冲突引用不存在的右侧证据");
  }
  for (const review of snapshot.reviews) {
    assertReference(factIds, review.factId, "审核决定引用不存在的事实");
  }
  for (const rejection of snapshot.rejections) {
    assertReference(sourceIds, rejection.sourceId, "拒绝记录引用不存在的来源");
  }
  for (const ignored of snapshot.ignored) {
    assertReference(sourceIds, ignored.sourceId, "忽略记录引用不存在的来源");
  }
}

export async function buildKnowledgeDatabase(snapshot: KnowledgeSnapshot, outputPath: string): Promise<void> {
  validateSnapshot(snapshot);
  await mkdir(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;
  try {
    writeDatabase(snapshot, temporaryPath);
    for (let attempt = 0; ; attempt++) {
      try {
        const target = await lstat(outputPath).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return undefined;
        });
        if (target) {
          if (!target.isFile() || target.nlink !== 1) throw new Error("知识库目标必须是单链接普通文件");
          const existing = new DatabaseSync(outputPath, { readOnly: true });
          try {
            if (existing.prepare("PRAGMA application_id").get()?.["application_id"] !== 1_381_453_135)
              throw new Error("拒绝覆盖其他应用的数据库：" + outputPath);
          } finally { existing.close(); }
        }
        await rename(temporaryPath, outputPath);
        return;
      } catch (error) {
        // 等待读者释放句柄。原位修改会让相同输入生成不同的 SQLite 文件。
        if (attempt >= 6 || process.platform !== "win32" ||
            !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function writeDatabase(snapshot: KnowledgeSnapshot, path: string): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA page_size=4096;
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=OFF;
      PRAGMA auto_vacuum=NONE;
      PRAGMA temp_store=MEMORY;
      PRAGMA application_id=1381453135;
      PRAGMA user_version=2;
      CREATE TABLE facts (
        spec_id TEXT PRIMARY KEY,
        original_identifier TEXT NOT NULL,
        aliases_zh TEXT NOT NULL,
        aliases_en TEXT NOT NULL,
        section_patterns TEXT NOT NULL,
        game_versions TEXT NOT NULL,
        value_type TEXT NOT NULL,
        status TEXT NOT NULL,
        description TEXT NOT NULL,
        constraints_json TEXT NOT NULL,
        source_ids_json TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        record_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE evidence (
        evidence_id TEXT PRIMARY KEY,
        fact_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        claim TEXT NOT NULL,
        supports INTEGER NOT NULL,
        record_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE sources (
        source_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        record_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE conflicts (
        conflict_id TEXT PRIMARY KEY,
        fact_id TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX evidence_fact_id ON evidence(fact_id, evidence_id);
      CREATE INDEX conflicts_fact_id ON conflicts(fact_id, conflict_id);
      CREATE VIRTUAL TABLE fact_fts USING fts5(
        spec_id UNINDEXED,
        original_identifier,
        aliases,
        section_patterns,
        description,
        constraints,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);
    database.exec("BEGIN IMMEDIATE");
    const insertFact = database.prepare(`
      INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = database.prepare(`
      INSERT INTO fact_fts(rowid, spec_id, original_identifier, aliases, section_patterns, description, constraints)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    snapshot.facts.forEach((fact, index) => {
      insertFact.run(
        fact.specId,
        fact.originalIdentifier,
        fact.aliases.zh.join(" "),
        fact.aliases.en.join(" "),
        fact.sectionPatterns.join(" "),
        fact.appliesTo.map((item) => `${item.version}:${item.channel}`).join(" "),
        fact.valueType,
        fact.status,
        fact.semantics.description,
        recordJson(fact.constraints),
        recordJson(fact.sourceIds),
        recordJson(fact.evidenceIds),
        recordJson(fact),
      );
      insertFts.run(
        index + 1,
        fact.specId,
        fact.originalIdentifier,
        [...fact.aliases.zh, ...fact.aliases.en].join(" "),
        fact.sectionPatterns.join(" "),
        fact.semantics.description,
        fact.constraints.join(" "),
      );
    });
    const insertEvidence = database.prepare("INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const evidence of snapshot.evidence) {
      insertEvidence.run(
        evidence.evidenceId,
        evidence.factId,
        evidence.sourceId,
        evidence.kind,
        evidence.claim,
        evidence.supports ? 1 : 0,
        recordJson(evidence),
      );
    }
    const insertSource = database.prepare("INSERT INTO sources VALUES (?, ?, ?, ?, ?)");
    for (const source of snapshot.sources) {
      insertSource.run(source.sourceId, source.kind, source.title, source.contentHash, recordJson(source));
    }
    const insertConflict = database.prepare("INSERT INTO conflicts VALUES (?, ?, ?, ?, ?)");
    for (const conflict of snapshot.conflicts) {
      insertConflict.run(
        conflict.conflictId,
        conflict.factId,
        conflict.severity,
        conflict.status,
        recordJson(conflict),
      );
    }
    database.exec("COMMIT");
    database.exec("INSERT INTO fact_fts(fact_fts) VALUES('optimize'); ANALYZE; VACUUM;");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // 没有活动事务时无需处理。
    }
    throw error;
  } finally {
    database.close();
  }
}
