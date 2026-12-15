//! 只读 SQLite FTS5 知识库检索与官方知识库自动发现。
//! 直接读取与 `@rwmod/kb` 完全兼容的 `rwmod.db`（application_id=1381453135, user_version=2）。

use rusqlite::{params_from_iter, Connection, OpenFlags};
use rwmod_schema::{ConflictRecord, EvidenceRecord, FactRecord, SourceRecord};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use thiserror::Error;

const APPLICATION_ID: i64 = 1_381_453_135;
const USER_VERSION: i64 = 2;

#[derive(Debug, Error)]
pub enum KbError {
    #[error("{0}")]
    Message(String),
    #[error("SQLite 错误：{0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON 解析错误：{0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pagination {
    pub total: usize,
    pub count: usize,
    pub offset: usize,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    #[serde(flatten)]
    pub page: Pagination,
    pub items: Vec<FactRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceResult {
    #[serde(flatten)]
    pub page: Pagination,
    pub items: Vec<SourceRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceResult {
    #[serde(flatten)]
    pub page: Pagination,
    pub items: Vec<EvidenceRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialKnowledgePaths {
    pub root_directory: PathBuf,
    pub rwmod_code_table_directory: PathBuf,
    pub data_manifest_path: PathBuf,
    pub database_path: PathBuf,
}

fn has_super_code_table(dir: &Path) -> bool {
    dir.join("rustedwarfare-rwmod")
        .join("DataBaseManifest.json")
        .is_file()
}

pub fn resolve_official_knowledge_paths(
    start_directory: Option<&Path>,
    explicit_database: Option<&Path>,
) -> Result<OfficialKnowledgePaths, KbError> {
    if let Some(db) = explicit_database {
        let root = db.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
        return Ok(OfficialKnowledgePaths {
            rwmod_code_table_directory: root.join("rustedwarfare-rwmod"),
            data_manifest_path: root.join("rustedwarfare-rwmod").join("DataBaseManifest.json"),
            root_directory: root,
            database_path: db.to_path_buf(),
        });
    }

    if let Ok(env_db) = std::env::var("RWMOD_KNOWLEDGE_DATABASE") {
        let db = PathBuf::from(env_db);
        let root = db.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
        return Ok(OfficialKnowledgePaths {
            rwmod_code_table_directory: root.join("rustedwarfare-rwmod"),
            data_manifest_path: root.join("rustedwarfare-rwmod").join("DataBaseManifest.json"),
            root_directory: root,
            database_path: db,
        });
    }

    if let Ok(env_root) = std::env::var("RWMOD_KNOWLEDGE_ROOT") {
        let root = PathBuf::from(env_root);
        if has_super_code_table(&root) {
            return Ok(OfficialKnowledgePaths {
                rwmod_code_table_directory: root.join("rustedwarfare-rwmod"),
                data_manifest_path: root.join("rustedwarfare-rwmod").join("DataBaseManifest.json"),
                database_path: root.join("rwmod.db"),
                root_directory: root,
            });
        }
    }

    let mut starts = Vec::new();
    if let Some(s) = start_directory {
        starts.push(s.to_path_buf());
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(p) = exe.parent() {
            starts.push(p.to_path_buf());
        }
    }

    let mut visited = HashSet::new();
    for start in starts {
        let mut cur = start;
        loop {
            for candidate in [cur.clone(), cur.join("knowledge")] {
                if visited.insert(candidate.clone()) && has_super_code_table(&candidate) {
                    return Ok(OfficialKnowledgePaths {
                        rwmod_code_table_directory: candidate.join("rustedwarfare-rwmod"),
                        data_manifest_path: candidate
                            .join("rustedwarfare-rwmod")
                            .join("DataBaseManifest.json"),
                        database_path: candidate.join("rwmod.db"),
                        root_directory: candidate,
                    });
                }
            }
            match cur.parent() {
                Some(parent) if parent != cur => cur = parent.to_path_buf(),
                _ => break,
            }
        }
    }

    Err(KbError::Message(
        "未找到官方 RWMod 知识仓库。请初始化 knowledge 子模块，或设置 RWMOD_KNOWLEDGE_ROOT / RWMOD_KNOWLEDGE_DATABASE。".to_string(),
    ))
}

fn fts_query(query: &str) -> Result<String, KbError> {
    let terms: Vec<&str> = query.split_whitespace().filter(|s| !s.is_empty()).collect();
    if terms.is_empty() {
        return Err(KbError::Message("查询不能为空".to_string()));
    }
    Ok(terms
        .into_iter()
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND "))
}

pub struct KnowledgeStore {
    conn: Connection,
}

impl KnowledgeStore {
    pub fn open(path: &Path) -> Result<Self, KbError> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| {
            KbError::Message(format!(
                "知识索引无法打开或已损坏：{}（{e}）。请运行 rwmod kb build 重建。",
                path.display()
            ))
        })?;

        let app_id: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let user_ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if app_id != APPLICATION_ID || user_ver != USER_VERSION {
            return Err(KbError::Message(format!(
                "知识索引版本标识不匹配：{}（application_id={app_id}, user_version={user_ver}）",
                path.display()
            )));
        }
        for table in ["facts", "evidence", "sources", "conflicts"] {
            let mut stmt = conn.prepare(&format!("SELECT 1 FROM {table} LIMIT 0"))?;
            let _ = stmt.query([])?;
        }
        Ok(Self { conn })
    }

    pub fn quick_check(&self) -> Result<bool, KbError> {
        let res: String = self
            .conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        Ok(res == "ok")
    }

    pub fn counts(&self) -> Result<BTreeMap<String, usize>, KbError> {
        let mut out = BTreeMap::new();
        for table in ["facts", "evidence", "sources", "conflicts"] {
            let count: i64 = self
                .conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            out.insert(table.to_string(), count as usize);
        }
        Ok(out)
    }

    pub fn search(
        &self,
        query: &str,
        limit: Option<usize>,
        offset: Option<usize>,
        status: Option<&str>,
    ) -> Result<SearchResult, KbError> {
        let limit = limit.unwrap_or(10);
        if !(1..=50).contains(&limit) {
            return Err(KbError::Message("limit 必须是 1 到 50 的整数".to_string()));
        }
        let offset = offset.unwrap_or(0);
        let fts = fts_query(query)?;

        let (total, items) = if let Some(st) = status {
            let total: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id WHERE fact_fts MATCH ?1 AND f.status = ?2",
                [&fts, st],
                |r| r.get(0),
            )?;
            let mut stmt = self.conn.prepare(
                "SELECT f.record_json FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id
                 WHERE fact_fts MATCH ?1 AND f.status = ?2
                 ORDER BY bm25(fact_fts), f.spec_id LIMIT ?3 OFFSET ?4",
            )?;
            let rows = stmt
                .query_map(rusqlite::params![fts, st, limit as i64, offset as i64], |r| {
                    r.get::<_, String>(0)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let items = rows
                .into_iter()
                .map(|raw| serde_json::from_str::<FactRecord>(&raw))
                .collect::<Result<Vec<_>, _>>()?;
            (total as usize, items)
        } else {
            let total: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id WHERE fact_fts MATCH ?1",
                [&fts],
                |r| r.get(0),
            )?;
            let mut stmt = self.conn.prepare(
                "SELECT f.record_json FROM fact_fts ft JOIN facts f ON f.spec_id = ft.spec_id
                 WHERE fact_fts MATCH ?1
                 ORDER BY bm25(fact_fts), f.spec_id LIMIT ?2 OFFSET ?3",
            )?;
            let rows = stmt
                .query_map(rusqlite::params![fts, limit as i64, offset as i64], |r| {
                    r.get::<_, String>(0)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let items = rows
                .into_iter()
                .map(|raw| serde_json::from_str::<FactRecord>(&raw))
                .collect::<Result<Vec<_>, _>>()?;
            (total as usize, items)
        };

        let count = items.len();
        let has_more = offset + count < total;
        Ok(SearchResult {
            page: Pagination {
                total,
                count,
                offset,
                has_more,
                next_offset: if has_more { Some(offset + count) } else { None },
            },
            items,
        })
    }

    pub fn get_fact(&self, spec_id: &str) -> Result<Option<FactRecord>, KbError> {
        let mut stmt = self
            .conn
            .prepare("SELECT record_json FROM facts WHERE spec_id = ?1")?;
        let mut rows = stmt.query([spec_id])?;
        if let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn find_facts_by_identifiers(
        &self,
        identifiers: &[String],
    ) -> Result<Vec<FactRecord>, KbError> {
        let mut unique: Vec<String> = identifiers
            .iter()
            .map(|s| s.to_ascii_lowercase())
            .collect();
        unique.sort();
        unique.dedup();

        let mut facts = Vec::new();
        for chunk in unique.chunks(500) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let sql = format!(
                "SELECT record_json FROM facts WHERE lower(original_identifier) IN ({placeholders}) ORDER BY spec_id"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params_from_iter(chunk.iter()), |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for raw in rows {
                facts.push(serde_json::from_str(&raw)?);
            }
        }
        Ok(facts)
    }

    pub fn get_evidence(&self, evidence_id: &str) -> Result<Option<EvidenceRecord>, KbError> {
        let mut stmt = self
            .conn
            .prepare("SELECT record_json FROM evidence WHERE evidence_id = ?1")?;
        let mut rows = stmt.query([evidence_id])?;
        if let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn list_evidence_for_fact(
        &self,
        fact_id: &str,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<EvidenceResult, KbError> {
        let limit = limit.unwrap_or(10);
        let offset = offset.unwrap_or(0);
        let total: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM evidence WHERE fact_id = ?1",
            [fact_id],
            |r| r.get(0),
        )?;
        let mut stmt = self.conn.prepare(
            "SELECT record_json FROM evidence WHERE fact_id = ?1 ORDER BY evidence_id LIMIT ?2 OFFSET ?3",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![fact_id, limit as i64, offset as i64], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let items = rows
            .into_iter()
            .map(|raw| serde_json::from_str::<EvidenceRecord>(&raw))
            .collect::<Result<Vec<_>, _>>()?;
        let count = items.len();
        let total = total as usize;
        let has_more = offset + count < total;
        Ok(EvidenceResult {
            page: Pagination {
                total,
                count,
                offset,
                has_more,
                next_offset: if has_more { Some(offset + count) } else { None },
            },
            items,
        })
    }

    pub fn list_sources(
        &self,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<SourceResult, KbError> {
        let limit = limit.unwrap_or(10);
        let offset = offset.unwrap_or(0);
        let total: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM sources", [], |r| r.get(0))?;
        let mut stmt = self.conn.prepare(
            "SELECT record_json FROM sources ORDER BY source_id LIMIT ?1 OFFSET ?2",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![limit as i64, offset as i64], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let items = rows
            .into_iter()
            .map(|raw| serde_json::from_str::<SourceRecord>(&raw))
            .collect::<Result<Vec<_>, _>>()?;
        let count = items.len();
        let total = total as usize;
        let has_more = offset + count < total;
        Ok(SourceResult {
            page: Pagination {
                total,
                count,
                offset,
                has_more,
                next_offset: if has_more { Some(offset + count) } else { None },
            },
            items,
        })
    }

    pub fn list_conflicts_for_fact(&self, fact_id: &str) -> Result<Vec<ConflictRecord>, KbError> {
        let mut stmt = self
            .conn
            .prepare("SELECT record_json FROM conflicts WHERE fact_id = ?1 ORDER BY conflict_id")?;
        let rows = stmt
            .query_map([fact_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|raw| serde_json::from_str::<ConflictRecord>(&raw).map_err(KbError::from))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_official_knowledge_db_if_present() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let db_path = manifest_dir
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("knowledge")
            .join("rwmod.db");
        if !db_path.is_file() {
            return;
        }
        let store = KnowledgeStore::open(&db_path).expect("open official rwmod.db");
        assert!(store.quick_check().expect("quick_check"));
        let res = store.search("maxHp", Some(5), Some(0), None).expect("search");
        assert!(res.page.total > 0);
        assert!(res
            .items
            .iter()
            .any(|f| f.original_identifier.eq_ignore_ascii_case("maxHp")));
    }
}
