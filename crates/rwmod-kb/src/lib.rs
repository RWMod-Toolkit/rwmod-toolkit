//! 只读 SQLite FTS5 知识库检索与官方知识库自动发现。
//! 直接读取与 `@rwmod/kb` 完全兼容的 `rwmod.db`（application_id=1381453135, user_version=2）。

use rusqlite::OptionalExtension;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use rwmod_schema::{ConflictRecord, EvidenceRecord, FactRecord, SourceRecord};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum KnowledgeQuery {
    SearchKnowledge {
        query: String,
        status: Option<String>,
        limit: Option<usize>,
        offset: Option<usize>,
    },
    GetFact {
        spec_id: String,
    },
    GetEvidence {
        evidence_id: Option<String>,
        fact_id: Option<String>,
        limit: Option<usize>,
        offset: Option<usize>,
    },
    ListKnowledgeSources {
        kind: Option<String>,
        redistribution: Option<String>,
        limit: Option<usize>,
        offset: Option<usize>,
    },
    CompareKnowledgeSources {
        spec_id: String,
        limit: Option<usize>,
        offset: Option<usize>,
    },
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
            data_manifest_path: root
                .join("rustedwarfare-rwmod")
                .join("DataBaseManifest.json"),
            root_directory: root,
            database_path: db.to_path_buf(),
        });
    }

    if let Ok(env_db) = std::env::var("RWMOD_KNOWLEDGE_DATABASE") {
        let db = PathBuf::from(env_db);
        let root = db.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
        return Ok(OfficialKnowledgePaths {
            rwmod_code_table_directory: root.join("rustedwarfare-rwmod"),
            data_manifest_path: root
                .join("rustedwarfare-rwmod")
                .join("DataBaseManifest.json"),
            root_directory: root,
            database_path: db,
        });
    }

    if let Ok(env_root) = std::env::var("RWMOD_KNOWLEDGE_ROOT") {
        let root = PathBuf::from(env_root);
        if has_super_code_table(&root) {
            return Ok(OfficialKnowledgePaths {
                rwmod_code_table_directory: root.join("rustedwarfare-rwmod"),
                data_manifest_path: root
                    .join("rustedwarfare-rwmod")
                    .join("DataBaseManifest.json"),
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

        conn.busy_timeout(std::time::Duration::from_secs(5))?;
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
            let count: i64 =
                self.conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            out.insert(table.to_string(), count as usize);
        }
        Ok(out)
    }

    pub fn data_version(&self) -> Result<i64, KbError> {
        Ok(self
            .conn
            .query_row("PRAGMA data_version", [], |r| r.get(0))?)
    }

    fn record<T: serde::de::DeserializeOwned>(raw: &str) -> Result<Value, KbError> {
        let record: Value = serde_json::from_str(raw)?;
        T::deserialize(&record)?;
        Ok(record)
    }

    fn records<T: serde::de::DeserializeOwned>(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> Result<Vec<Value>, KbError> {
        let mut statement = self.conn.prepare_cached(sql)?;
        let rows = statement.query_map(args, |row| row.get::<_, String>(0))?;
        rows.map(|row| Self::record::<T>(&row?)).collect()
    }

    fn fact(&self, id: &str) -> Result<Option<Value>, KbError> {
        let raw = self
            .conn
            .query_row(
                "SELECT record_json FROM facts WHERE spec_id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        raw.map(|s| Self::record::<FactRecord>(&s)).transpose()
    }

    // 只拼接内置 SQL 片段。分页和总数使用同一过滤条件，原始记录留给宿主的严格模式校验。
    fn page<T: serde::de::DeserializeOwned>(
        &self,
        select: &str,
        from: &str,
        order: &str,
        params: &[&str],
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<Value, KbError> {
        let limit = limit.unwrap_or(10);
        let offset = offset.unwrap_or(0);
        if !(1..=50).contains(&limit) || offset > i32::MAX as usize {
            return Err(KbError::Message(
                "limit 必须是 1 到 50 的整数，offset 必须是 0 到 2147483647 的整数".into(),
            ));
        }
        let total: usize = self.conn.query_row(
            &format!("SELECT count(*) FROM {from}"),
            params_from_iter(params),
            |r| r.get(0),
        )?;
        let mut bindings: Vec<&dyn rusqlite::ToSql> =
            params.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        bindings.push(&limit);
        bindings.push(&offset);
        let items = self.records::<T>(
            &format!("SELECT {select} FROM {from} ORDER BY {order} LIMIT ? OFFSET ?"),
            bindings.as_slice(),
        )?;
        let end = offset + items.len();
        let mut result = json!({"total":total,"count":items.len(),"offset":offset,"items":items,"hasMore":end<total});
        if end < total {
            result["nextOffset"] = json!(end);
        }
        Ok(result)
    }

    pub fn query(&self, query: KnowledgeQuery) -> Result<Value, KbError> {
        use KnowledgeQuery::*;
        match query {
            SearchKnowledge {
                query,
                status,
                limit,
                offset,
            } => {
                let fts = fts_query(&query)?;
                let mut from =
                    "fact_fts ft JOIN facts f ON f.spec_id=ft.spec_id WHERE fact_fts MATCH ?"
                        .to_owned();
                let mut params = vec![fts.as_str()];
                if let Some(s) = status.as_deref() {
                    if !matches!(
                        s,
                        "candidate"
                            | "conflicted"
                            | "reviewed"
                            | "confirmed"
                            | "rejected"
                            | "deprecated"
                    ) {
                        return Err(KbError::Message("无效的事实状态".into()));
                    }
                    from.push_str(" AND f.status=?");
                    params.push(s);
                }
                self.page::<FactRecord>(
                    "f.record_json",
                    &from,
                    "bm25(fact_fts), f.spec_id",
                    &params,
                    limit,
                    offset,
                )
            }
            GetFact { spec_id } => {
                let fact = self.fact(&spec_id)?;
                Ok(json!({"found":fact.is_some(),"fact":fact}))
            }
            GetEvidence {
                evidence_id,
                fact_id,
                limit,
                offset,
            } => {
                let (column, value) = match (evidence_id, fact_id) {
                    (Some(id), None) => ("evidence_id", id),
                    (None, Some(id)) => ("fact_id", id),
                    _ => {
                        return Err(KbError::Message(
                            "必须且只能提供 evidenceId 或 factId 之一".into(),
                        ))
                    }
                };
                self.page::<EvidenceRecord>(
                    "record_json",
                    &format!("evidence WHERE {column}=?"),
                    "evidence_id",
                    &[&value],
                    limit,
                    offset,
                )
            }
            ListKnowledgeSources {
                kind,
                redistribution,
                limit,
                offset,
            } => {
                let mut from = "sources WHERE 1".to_owned();
                let mut params = vec![];
                if let Some(k) = kind.as_deref() {
                    if !matches!(
                        k,
                        "wiki"
                            | "codeTableText"
                            | "codeTableJson"
                            | "rwiniPlugin"
                            | "rustAssistantTables"
                            | "rwmodCodeTable"
                            | "xls"
                            | "tutorial"
                            | "thirdPartyReconstruction"
                            | "codegraphSymbol"
                            | "localReverse"
                    ) {
                        return Err(KbError::Message("无效的来源类型".into()));
                    }
                    from.push_str(" AND kind=?");
                    params.push(k);
                }
                if let Some(r) = redistribution.as_deref() {
                    if !matches!(r, "allowed" | "metadataOnly" | "localOnly") {
                        return Err(KbError::Message("无效的再分发范围".into()));
                    }
                    from.push_str(" AND json_extract(record_json,'$.redistribution')=?");
                    params.push(r);
                }
                self.page::<SourceRecord>("record_json", &from, "source_id", &params, limit, offset)
            }
            CompareKnowledgeSources {
                spec_id,
                limit,
                offset,
            } => {
                let fact = self.fact(&spec_id)?;
                let mut result = self.page::<SourceRecord>(
                    "s.record_json",
                    "sources s JOIN (SELECT DISTINCT source_id FROM evidence WHERE fact_id=?) e ON e.source_id=s.source_id",
                    "s.source_id", &[&spec_id], limit, offset,
                )?;
                for source in result["items"].as_array_mut().unwrap() {
                    let id = source["sourceId"]
                        .as_str()
                        .ok_or_else(|| KbError::Message("来源缺少 sourceId".into()))?;
                    let evidence = self.records::<EvidenceRecord>("SELECT record_json FROM evidence WHERE fact_id=? AND source_id=? ORDER BY evidence_id",[&spec_id,id])?;
                    *source = json!({"source":source,"evidence":evidence});
                }
                result["found"] = json!(fact.is_some());
                result["fact"] = json!(fact);
                result["specId"] = json!(spec_id);
                result["conflicts"] = Value::Array(self.records::<ConflictRecord>(
                    "SELECT record_json FROM conflicts WHERE fact_id=? ORDER BY conflict_id",
                    [spec_id],
                )?);
                Ok(result)
            }
        }
    }

    pub fn facts_by_identifiers<T: serde::de::DeserializeOwned>(
        &self,
        identifiers: &[String],
    ) -> Result<Vec<T>, KbError> {
        let mut seen = HashSet::new();
        let unique: Vec<_> = identifiers
            .iter()
            .map(|s| s.to_lowercase())
            .filter(|s| seen.insert(s.clone()))
            .collect();
        let mut facts = vec![];
        for chunk in unique.chunks(500) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut stmt=self.conn.prepare(&format!("SELECT record_json FROM facts WHERE lower(original_identifier) IN ({placeholders}) ORDER BY spec_id"))?;
            for row in stmt.query_map(params_from_iter(chunk.iter()), |r| r.get::<_, String>(0))? {
                facts.push(serde_json::from_str(&row?)?);
            }
        }
        Ok(facts)
    }

    pub fn find_facts_by_identifiers(
        &self,
        identifiers: &[String],
    ) -> Result<Vec<FactRecord>, KbError> {
        self.facts_by_identifiers(identifiers)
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
        let run = |v| store.query(serde_json::from_value(v).unwrap()).unwrap();
        let res = run(json!({"op":"search_knowledge","query":"maxHp","limit":5}));
        let fact = res["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| {
                f["originalIdentifier"]
                    .as_str()
                    .unwrap()
                    .eq_ignore_ascii_case("maxHp")
            })
            .unwrap();
        let comparison = run(json!({"op":"compare_knowledge_sources","specId":fact["specId"]}));
        assert_eq!(&comparison["fact"], fact);
        let source = &comparison["items"][0]["source"];
        let sources = run(
            json!({"op":"list_knowledge_sources","kind":source["kind"],"redistribution":source["redistribution"]}),
        );
        assert!(sources["items"].as_array().unwrap().contains(source));
        let evidence = &comparison["items"][0]["evidence"][0];
        let by_id = run(json!({"op":"get_evidence","evidenceId":evidence["evidenceId"]}));
        assert_eq!(&by_id["items"][0], evidence);
        assert_eq!(by_id["total"], 1);
    }
}
