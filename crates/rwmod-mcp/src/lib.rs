//! 原生 stdio JSON-RPC 2.0 RWMod MCP 服务器（权限感知白名单、零 Node 启动开销）。

use rwmod_core::{
    apply_change_plan, describe_asset_visual, inspect_change_plan, prepare_change_plan,
    query_project_action_timing, query_project_unit_actions, resolve_effective, scan_project,
    ApplyChangeResult, EffectiveIndex, EffectiveLookups, ProjectUnitActionsQuery, ScanOptions,
    DEFAULT_TILE_SIZE_PX,
};
use rwmod_kb::{resolve_official_knowledge_paths, KnowledgeStore};
use rwmod_schema::{ChangeOperation, ChangePlan, ProjectConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum McpError {
    #[error("{0}")]
    Message(String),
    #[error("{}", .0.failure.as_deref().unwrap_or("变更计划应用失败"))]
    ChangeApply(ApplyChangeResult),
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("JSON 错误：{0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Core(#[from] rwmod_core::CoreError),
    #[error("{0}")]
    Kb(#[from] rwmod_kb::KbError),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProjectEntry {
    pub project_id: String,
    pub config_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig {
    pub schema_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge_database: Option<String>,
    #[serde(default)]
    pub projects: Vec<McpProjectEntry>,
}

pub struct McpServer {
    projects: HashMap<String, PathBuf>,
    knowledge_db: Option<PathBuf>,
}

impl McpServer {
    pub fn from_config_path(config_path: &Path) -> Result<Self, McpError> {
        let base_dir = config_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let (projects, knowledge_database) = if config_path.is_file() {
            let raw = std::fs::read_to_string(config_path)?;
            let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
            let input: Value = serde_json::from_str(text)?;
            if input.get("projectId").is_some() || input.get("projectType").is_some() {
                let project: ProjectConfig = serde_json::from_str(text)?;
                project.validate().map_err(rwmod_core::CoreError::from)?;
                (
                    HashMap::from([(project.project_id, config_path.to_path_buf())]),
                    None,
                )
            } else {
                let cfg: McpConfig = serde_json::from_str(text)?;
                let projects = cfg
                    .projects
                    .into_iter()
                    .map(|entry| (entry.project_id, base_dir.join(entry.config_path)))
                    .collect();
                (projects, cfg.knowledge_database)
            }
        } else {
            (HashMap::new(), None)
        };

        let knowledge_db = match knowledge_database {
            Some(db) => {
                let p = PathBuf::from(db);
                Some(if p.is_absolute() { p } else { base_dir.join(p) })
            }
            None => resolve_official_knowledge_paths(Some(&base_dir), None)
                .ok()
                .map(|p| p.database_path),
        };

        Ok(Self {
            projects,
            knowledge_db,
        })
    }

    fn open_kb(&self) -> Result<KnowledgeStore, McpError> {
        let db = self
            .knowledge_db
            .as_deref()
            .ok_or_else(|| McpError::Message("未配置或未发现 RWMod 知识库 rwmod.db".to_string()))?;
        Ok(KnowledgeStore::open(db)?)
    }

    fn resolve_project(&self, project_id: &str) -> Result<&PathBuf, McpError> {
        self.projects.get(project_id).ok_or_else(|| {
            McpError::Message(format!("项目不在 MCP 白名单中：{project_id}"))
        })
    }

    pub fn tool_definitions(&self) -> Value {
        json!([
            {
                "name": "search_knowledge",
                "description": "在只读 SQLite FTS5 知识库中检索 RWMod 属性与规范事实。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 },
                        "status": { "type": "string" }
                    },
                    "required": ["query"]
                }
            },
            {
                "name": "get_fact",
                "description": "按稳定 specId 读取规范事实详情。",
                "inputSchema": {
                    "type": "object",
                    "properties": { "specId": { "type": "string" } },
                    "required": ["specId"]
                }
            },
            {
                "name": "project_summary",
                "description": "扫描白名单模组项目并返回哈希、文件数、符号/引用/诊断统计。",
                "inputSchema": {
                    "type": "object",
                    "properties": { "projectId": { "type": "string" } },
                    "required": ["projectId"]
                }
            },
            {
                "name": "project_diagnose",
                "description": "分页查询白名单项目的静态诊断结果。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "severity": { "type": "string" },
                        "code": { "type": "string" },
                        "path": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "required": ["projectId"]
                }
            },
            {
                "name": "resolve_effective",
                "description": "解析指定配置文件经 copyFrom、all-units.template 与静态宏展开后的有效属性；传 sectionsOnly=true 仅列节名和属性数。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "path": { "type": "string" },
                        "section": { "type": "string" },
                        "sectionsOnly": { "type": "boolean" },
                        "full": { "type": "boolean" }
                    },
                    "required": ["projectId", "path"]
                }
            },
            {
                "name": "inspect_symbol",
                "description": "按名称与种类查询项目符号。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "name": { "type": "string" },
                        "kind": { "type": "string" }
                    },
                    "required": ["projectId"]
                }
            },
            {
                "name": "prepare_change_plan",
                "description": "预演变更操作、校验知识库禁写策略与新增错误回归，返回带 planHash 的 ChangePlan。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "intent": { "type": "string" },
                        "operations": { "type": "array" },
                        "explicitActions": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["projectId", "intent", "operations"]
                }
            },
            {
                "name": "change_inspect",
                "description": "检查已生成的 ChangePlan 在当前基线上的文件差异、有效属性变化与诊断增减。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "plan": { "type": "object" },
                        "path": { "type": "string" },
                        "section": { "type": "string" }
                    },
                    "required": ["projectId", "plan"]
                }
            },
            {
                "name": "apply_change_plan",
                "description": "校验计划哈希与基线哈希后事务式应用 ChangePlan 并创建历史快照。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "plan": { "type": "object" },
                        "authorizedPlanHash": { "type": "string" }
                    },
                    "required": ["projectId", "plan"]
                }
            },
            {
                "name": "unit_actions",
                "description": "查询白名单项目中单位的静态行动目录、可建造单位列表或自动触发定时分析，支持 kind/search 过滤与分页。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "path": { "type": "string" },
                        "unitName": { "type": "string" },
                        "symbolId": { "type": "string" },
                        "action": { "type": "string" },
                        "kind": { "type": "string", "enum": ["action", "hiddenAction", "build"] },
                        "search": { "type": "string" },
                        "timing": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "required": ["projectId"]
                }
            },
            {
                "name": "asset_visual",
                "description": "检查指定素材的像素尺寸、图集帧数与在各引用单位中的引擎显示尺寸。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "path": { "type": "string" },
                        "tileSizePx": { "type": "number" },
                        "globalScale": { "type": "number" },
                        "maxReferences": { "type": "integer", "minimum": 1, "maximum": 1000 }
                    },
                    "required": ["projectId", "path"]
                }
            },
            {
                "name": "find_references",
                "description": "分页查询白名单项目中的跨文件符号、继承与素材引用。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "path": { "type": "string" },
                        "target": { "type": "string" },
                        "kind": { "type": "string" },
                        "includeExternal": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "required": ["projectId"]
                }
            },
            {
                "name": "list_assets",
                "description": "分页列出白名单项目的素材文件及可选容器视觉元数据。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "prefix": { "type": "string" },
                        "query": { "type": "string" },
                        "visual": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "required": ["projectId"]
                }
            }
        ])
    }

    pub fn call_tool(&self, name: &str, args: &Value) -> Result<Value, McpError> {
        match name {
            "search_knowledge" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 query 参数".to_string()))?;
                let limit = args.get("limit").and_then(Value::as_u64).map(|v| v as usize);
                let offset = args.get("offset").and_then(Value::as_u64).map(|v| v as usize);
                let status = args.get("status").and_then(Value::as_str);
                let res = self.open_kb()?.search(query, limit, offset, status)?;
                Ok(serde_json::to_value(res)?)
            }
            "get_fact" => {
                let spec_id = args
                    .get("specId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 specId 参数".to_string()))?;
                let fact = self.open_kb()?.get_fact(spec_id)?;
                Ok(json!({ "found": fact.is_some(), "fact": fact }))
            }
            "project_summary" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let mut err = 0usize;
                let mut warn = 0usize;
                let mut info = 0usize;
                let mut engine_fatal = 0usize;
                for d in &idx.diagnostics {
                    match d.severity {
                        rwmod_schema::DiagnosticSeverity::Error => err += 1,
                        rwmod_schema::DiagnosticSeverity::Warning => warn += 1,
                        rwmod_schema::DiagnosticSeverity::Info => info += 1,
                    }
                    if d.engine_fatal == Some(true) {
                        engine_fatal += 1;
                    }
                }
                let mut symbols_by_kind: BTreeMap<String, usize> = BTreeMap::new();
                for s in &idx.symbols {
                    *symbols_by_kind.entry(s.kind.clone()).or_insert(0) += 1;
                }
                let mut references_by_kind: BTreeMap<String, usize> = BTreeMap::new();
                for r in &idx.references {
                    *references_by_kind.entry(r.kind.clone()).or_insert(0) += 1;
                }
                Ok(json!({
                    "projectId": idx.config.project_id,
                    "projectHash": idx.project_hash,
                    "target": idx.config.target,
                    "configPath": idx.config_path.to_string_lossy(),
                    "modRoot": idx.root.to_string_lossy(),
                    "configFileCount": idx.config_files.len(),
                    "assetCount": idx.assets.len(),
                    "symbolCount": idx.symbols.len(),
                    "referenceCount": idx.references.len(),
                    "diagnosticCount": idx.diagnostics.len(),
                    "engineFatalCount": engine_fatal,
                    "diagnosticsBySeverity": { "error": err, "warning": warn, "info": info },
                    "symbolsByKind": symbols_by_kind,
                    "referencesByKind": references_by_kind,
                }))
            }
            "project_diagnose" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let sev = args.get("severity").and_then(Value::as_str);
                let code = args.get("code").and_then(Value::as_str);
                let path = args.get("path").and_then(Value::as_str);
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize;
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;

                let sources_by_path: HashMap<&str, &[u8]> = idx
                    .config_files
                    .iter()
                    .map(|f| (f.path.as_str(), f.document.source.as_slice()))
                    .collect();
                let mut filtered: Vec<_> = idx
                    .diagnostics
                    .iter()
                    .filter(|d| {
                        sev.is_none_or(|s| format!("{:?}", d.severity).eq_ignore_ascii_case(s))
                            && code.is_none_or(|c| d.code == c)
                            && path.is_none_or(|p| d.path.as_deref() == Some(p))
                    })
                    .collect();
                filtered.sort_by(|a, b| {
                    let rank = |s: rwmod_schema::DiagnosticSeverity| match s {
                        rwmod_schema::DiagnosticSeverity::Error => 0u8,
                        rwmod_schema::DiagnosticSeverity::Warning => 1,
                        rwmod_schema::DiagnosticSeverity::Info => 2,
                    };
                    rank(a.severity)
                        .cmp(&rank(b.severity))
                        .then_with(|| {
                            rwmod_schema::cmp_en(
                                a.path.as_deref().unwrap_or(""),
                                b.path.as_deref().unwrap_or(""),
                            )
                        })
                        .then_with(|| {
                            a.range
                                .map(|r| r.start_byte)
                                .unwrap_or(0)
                                .cmp(&b.range.map(|r| r.start_byte).unwrap_or(0))
                        })
                        .then_with(|| rwmod_schema::cmp_en(&a.code, &b.code))
                        .then_with(|| rwmod_schema::cmp_en(&a.diagnostic_id, &b.diagnostic_id))
                });
                let total = filtered.len();
                let items: Vec<Value> = filtered
                    .into_iter()
                    .skip(offset)
                    .take(limit)
                    .map(|d| {
                        let mut val = serde_json::to_value(d).unwrap();
                        if let (Some(p), Some(r), Some(obj)) =
                            (d.path.as_deref(), d.range, val.as_object_mut())
                        {
                            if let Some(src) = sources_by_path.get(p) {
                                let (line, col) = byte_offset_to_line_col(src, r.start_byte);
                                obj.insert("line".to_string(), json!(line));
                                obj.insert("column".to_string(), json!(col));
                            }
                        }
                        val
                    })
                    .collect();
                let has_more = offset + items.len() < total;
                Ok(json!({
                    "projectId": idx.config.project_id,
                    "projectHash": idx.project_hash,
                    "total": total,
                    "count": items.len(),
                    "offset": offset,
                    "hasMore": has_more,
                    "items": items,
                }))
            }
            "resolve_effective" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let path = args
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 path 参数".to_string()))?;
                let section = args.get("section").and_then(Value::as_str);
                let sections_only = args
                    .get("sectionsOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let full = args.get("full").and_then(Value::as_bool).unwrap_or(false);
                let idx = scan_project(
                    self.resolve_project(pid)?,
                    ScanOptions {
                        include_orphan_asset_diagnostics: false,
                    },
                )?;
                let eff_idx = EffectiveIndex {
                    config: &idx.config,
                    config_files: &idx.config_files,
                    references: &idx.references,
                };
                let lookups = EffectiveLookups::build(&eff_idx);
                let eff = resolve_effective(&eff_idx, &lookups, path, section)?;
                if sections_only {
                    let mut counts: HashMap<&str, usize> = HashMap::new();
                    for p in &eff.properties {
                        *counts.entry(p.section.as_str()).or_insert(0) += 1;
                    }
                    let order_idx: HashMap<&str, usize> = eff
                        .inheritance_order
                        .iter()
                        .enumerate()
                        .map(|(i, p)| (p.as_str(), i))
                        .collect();
                    let secs: Vec<Value> = eff
                        .sections
                        .iter()
                        .map(|s| {
                            let mut obj = serde_json::Map::new();
                            obj.insert("name".to_string(), json!(s.name));
                            if let Some(&idx) = order_idx.get(s.path.as_str()) {
                                obj.insert("sourceIndex".to_string(), json!(idx));
                            } else {
                                obj.insert("path".to_string(), json!(s.path));
                            }
                            obj.insert(
                                "propertyCount".to_string(),
                                json!(counts.get(s.name.as_str()).copied().unwrap_or(0)),
                            );
                            Value::Object(obj)
                        })
                        .collect();
                    return Ok(json!({
                        "path": eff.path,
                        "loadable": eff.loadable,
                        "inheritanceOrder": eff.inheritance_order,
                        "sectionCount": eff.sections.len(),
                        "propertyCount": eff.properties.len(),
                        "sections": secs,
                        "diagnostics": eff.diagnostics,
                    }));
                }
                if full {
                    return Ok(serde_json::to_value(eff)?);
                }
                let props: Vec<Value> = eff
                    .properties
                    .iter()
                    .map(|p| {
                        let mut obj = serde_json::Map::new();
                        obj.insert("section".to_string(), json!(p.section));
                        obj.insert("key".to_string(), json!(p.key));
                        obj.insert("value".to_string(), json!(p.value));
                        if p.raw_value != p.value {
                            obj.insert("rawValue".to_string(), json!(p.raw_value));
                        }
                        obj.insert("sourcePath".to_string(), json!(p.source_path));
                        if p.source_section != p.section {
                            obj.insert("sourceSection".to_string(), json!(p.source_section));
                        }
                        if p.source_key != p.key {
                            obj.insert("sourceKey".to_string(), json!(p.source_key));
                        }
                        obj.insert("range".to_string(), json!(p.range));
                        if !p.overridden.is_empty() {
                            obj.insert("overridden".to_string(), json!(p.overridden));
                        }
                        Value::Object(obj)
                    })
                    .collect();
                Ok(json!({
                    "path": eff.path,
                    "loadable": eff.loadable,
                    "inheritanceOrder": eff.inheritance_order,
                    "sections": eff.sections,
                    "properties": props,
                    "diagnostics": eff.diagnostics,
                }))
            }
            "inspect_symbol" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let name = args.get("name").and_then(Value::as_str);
                let kind = args.get("kind").and_then(Value::as_str);
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let items: Vec<_> = idx
                    .symbols
                    .into_iter()
                    .filter(|s| {
                        name.is_none_or(|n| s.name.eq_ignore_ascii_case(n))
                            && kind.is_none_or(|k| s.kind == k)
                    })
                    .take(50)
                    .collect();
                Ok(json!({ "count": items.len(), "items": items }))
            }
            "prepare_change_plan" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let intent = args
                    .get("intent")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 intent 参数".to_string()))?;
                let ops: Vec<ChangeOperation> = serde_json::from_value(
                    args.get("operations")
                        .cloned()
                        .ok_or_else(|| McpError::Message("缺少 operations 参数".to_string()))?,
                )?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let mut metadata = BTreeMap::new();
                if let Some(ea) = args.get("explicitActions").filter(|v| v.is_array()) {
                    metadata.insert("explicitActions".to_string(), ea.clone());
                }
                let plan = prepare_change_plan(&idx, intent, ops, metadata)?;
                Ok(serde_json::to_value(plan)?)
            }
            "change_inspect" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let plan: ChangePlan = serde_json::from_value(
                    args.get("plan")
                        .cloned()
                        .ok_or_else(|| McpError::Message("缺少 plan 参数".to_string()))?,
                )?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                Ok(inspect_change_plan(
                    &idx,
                    &plan,
                    args.get("path").and_then(Value::as_str),
                    args.get("section").and_then(Value::as_str),
                )?)
            }
            "apply_change_plan" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let plan: ChangePlan = serde_json::from_value(
                    args.get("plan")
                        .cloned()
                        .ok_or_else(|| McpError::Message("缺少 plan 参数".to_string()))?,
                )?;
                let auth = args.get("authorizedPlanHash").and_then(Value::as_str);
                let res = apply_change_plan(self.resolve_project(pid)?, &plan, auth)?;
                if !res.applied {
                    return Err(McpError::ChangeApply(res));
                }
                Ok(serde_json::to_value(res)?)
            }
            "unit_actions" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let q = ProjectUnitActionsQuery {
                    path: args.get("path").and_then(Value::as_str).map(str::to_string),
                    unit_name: args
                        .get("unitName")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    name: args.get("name").and_then(Value::as_str).map(str::to_string),
                    symbol_id: args
                        .get("symbolId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    action: args.get("action").and_then(Value::as_str).map(str::to_string),
                };
                if args.get("timing").and_then(Value::as_bool) == Some(true) {
                    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
                    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                    Ok(query_project_action_timing(&idx, &q, None, limit, offset)?)
                } else {
                    let res = query_project_unit_actions(&idx, &q)?;
                    let kind = args.get("kind").and_then(Value::as_str);
                    let search = args.get("search").and_then(Value::as_str).map(|s| s.to_lowercase());
                    let limit = args.get("limit").and_then(Value::as_u64).map(|v| v as usize);
                    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let filtered: Vec<_> = res
                        .actions
                        .iter()
                        .filter(|a| {
                            if let Some(k) = kind {
                                if a.kind != k {
                                    return false;
                                }
                            }
                            if let Some(ref s) = search {
                                let hay = format!(
                                    "{}\0{}\0{}\0{}\0{}",
                                    a.action_id,
                                    a.section,
                                    a.title.as_deref().unwrap_or(""),
                                    a.description.as_deref().unwrap_or(""),
                                    a.production_target.as_deref().unwrap_or("")
                                )
                                .to_lowercase();
                                if !hay.contains(s.as_str()) {
                                    return false;
                                }
                            }
                            true
                        })
                        .collect();
                    let total_actions = filtered.len();
                    let paged: Vec<_> = match limit {
                        Some(lim) => filtered.into_iter().skip(offset).take(lim).collect(),
                        None => filtered.into_iter().skip(offset).collect(),
                    };
                    let has_more = offset + paged.len() < total_actions;
                    let compact_actions: Vec<Value> = paged
                        .iter()
                        .map(|a| {
                            let mut obj = serde_json::Map::new();
                            obj.insert("actionId".to_string(), json!(a.action_id));
                            obj.insert("stableId".to_string(), json!(a.stable_id));
                            obj.insert("kind".to_string(), json!(a.kind));
                            obj.insert("hidden".to_string(), json!(a.hidden));
                            obj.insert("section".to_string(), json!(a.section));
                            if let Some(t) = &a.title {
                                obj.insert("title".to_string(), json!(t));
                            }
                            if let Some(d) = &a.description {
                                obj.insert("description".to_string(), json!(d));
                            }
                            if let Some(p) = &a.price {
                                obj.insert("price".to_string(), json!(p));
                            }
                            if let Some(pt) = &a.production_target {
                                obj.insert("productionTarget".to_string(), json!(pt));
                            }
                            if a.production_targets.len() > 1 {
                                obj.insert("productionTargets".to_string(), json!(a.production_targets));
                            }
                            if let Some(vc) = &a.visible_condition {
                                obj.insert("visibleCondition".to_string(), json!(vc));
                                obj.insert("visibility".to_string(), json!(a.visibility));
                            }
                            if let Some(lc) = &a.locked_condition {
                                obj.insert("lockedCondition".to_string(), json!(lc));
                                obj.insert("lock".to_string(), json!(a.lock));
                            }
                            obj.insert("sourcePath".to_string(), json!(a.source_path));
                            if a.source_paths.len() > 1
                                || a.source_paths.first().map(String::as_str) != Some(a.source_path.as_str())
                            {
                                obj.insert("sourcePaths".to_string(), json!(a.source_paths));
                            }
                            obj.insert("inherited".to_string(), json!(a.inherited));
                            if let Some(ev) = &a.evidence {
                                obj.insert("evidence".to_string(), json!(ev));
                            }
                            Value::Object(obj)
                        })
                        .collect();
                    let mut out = serde_json::Map::new();
                    out.insert("projectId".to_string(), json!(res.project_id));
                    out.insert("projectHash".to_string(), json!(res.project_hash));
                    out.insert("static".to_string(), json!(res.is_static));
                    out.insert("evaluation".to_string(), json!(res.evaluation));
                    out.insert("logicBooleanEvaluated".to_string(), json!(res.logic_boolean_evaluated));
                    out.insert("unit".to_string(), json!(res.unit));
                    out.insert("totalActions".to_string(), json!(total_actions));
                    out.insert("actionCount".to_string(), json!(compact_actions.len()));
                    if offset > 0 || limit.is_some() {
                        out.insert("offset".to_string(), json!(offset));
                        out.insert("hasMore".to_string(), json!(has_more));
                    }
                    out.insert("actions".to_string(), Value::Array(compact_actions));
                    out.insert("buildableUnits".to_string(), json!(res.buildable_units));
                    out.insert("diagnostics".to_string(), json!(res.diagnostics));
                    out.insert("notes".to_string(), json!(res.notes));
                    Ok(Value::Object(out))
                }
            }
            "asset_visual" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let path = args
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 path 参数".to_string()))?;
                let tile_size = args
                    .get("tileSizePx")
                    .and_then(Value::as_f64)
                    .unwrap_or(DEFAULT_TILE_SIZE_PX);
                let global_scale = args
                    .get("globalScale")
                    .and_then(Value::as_f64)
                    .unwrap_or(1.0);
                let max_refs = args
                    .get("maxReferences")
                    .and_then(Value::as_u64)
                    .unwrap_or(20) as usize;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                Ok(describe_asset_visual(
                    &idx,
                    path,
                    tile_size,
                    global_scale,
                    max_refs,
                )?)
            }
            "find_references" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let include_ext = args
                    .get("includeExternal")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let path_f = args.get("path").and_then(Value::as_str);
                let target_f = args.get("target").and_then(Value::as_str);
                let kind_f = args.get("kind").and_then(Value::as_str);
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let filtered: Vec<_> = idx
                    .references
                    .into_iter()
                    .filter(|r| {
                        (include_ext || !r.external)
                            && path_f.is_none_or(|p| r.path == p)
                            && target_f
                                .is_none_or(|t| r.target.to_lowercase().contains(&t.to_lowercase()))
                            && kind_f.is_none_or(|k| r.kind == k)
                    })
                    .collect();
                let total = filtered.len();
                let items: Vec<_> = filtered.into_iter().skip(offset).take(limit).collect();
                Ok(json!({
                    "total": total,
                    "count": items.len(),
                    "offset": offset,
                    "hasMore": offset + items.len() < total,
                    "items": items,
                }))
            }
            "list_assets" => {
                let pid = args
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".to_string()))?;
                let idx = scan_project(self.resolve_project(pid)?, ScanOptions::default())?;
                let prefix = args.get("prefix").and_then(Value::as_str);
                let query = args.get("query").and_then(Value::as_str);
                let visual = args.get("visual").and_then(Value::as_bool).unwrap_or(false);
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let filtered: Vec<Value> = idx
                    .assets
                    .into_iter()
                    .filter(|a| {
                        prefix.is_none_or(|p| a.path.starts_with(p))
                            && query
                                .is_none_or(|q| a.path.to_lowercase().contains(&q.to_lowercase()))
                    })
                    .map(|mut a| {
                        if !visual {
                            a.visual = None;
                        }
                        serde_json::to_value(a).unwrap()
                    })
                    .collect();
                let total = filtered.len();
                let items: Vec<_> = filtered.into_iter().skip(offset).take(limit).collect();
                Ok(json!({
                    "total": total,
                    "count": items.len(),
                    "offset": offset,
                    "hasMore": offset + items.len() < total,
                    "items": items,
                }))
            }
            other => Err(McpError::Message(format!("未知 MCP 工具：{other}"))),
        }
    }

    pub fn handle_message(&self, line: &str) -> Option<Value> {
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                }));
            }
        };
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        // 通知无 id，无需响应
        if id.is_none() || method.starts_with("notifications/") {
            return None;
        }
        let id = id.unwrap();

        let response = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "rwmod-mcp-rs", "version": env!("CARGO_PKG_VERSION") }
                }
            }),
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": self.tool_definitions() }
            }),
            "tools/call" => {
                let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match self.call_tool(tool_name, &args) {
                    Ok(structured) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": summarize_mcp_result(tool_name, &structured) }],
                            "structuredContent": structured,
                            "isError": false
                        }
                    }),
                    Err(McpError::ChangeApply(result)) => {
                        let message = result.failure.as_deref().unwrap_or("变更计划应用失败");
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": message }],
                                "structuredContent": { "code": "RWMOD_CHANGE_APPLY_FAILED", "message": message, "details": result },
                                "isError": true
                            }
                        })
                    }
                    Err(e) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": e.to_string() }],
                            "isError": true
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }),
        };
        Some(response)
    }

    pub fn serve_stdio(&self) -> Result<(), McpError> {
        let stdin = std::io::stdin();
        let stdout = std::io::stdout();
        let mut out = stdout.lock();
        for line in stdin.lock().lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(resp) = self.handle_message(trimmed) {
                writeln!(out, "{}", serde_json::to_string(&resp)?)?;
                out.flush()?;
            }
        }
        Ok(())
    }
}

fn byte_offset_to_line_col(source: &[u8], byte_offset: usize) -> (usize, usize) {
    let clamped = byte_offset.min(source.len());
    let prefix = &source[..clamped];
    let mut line = 1usize;
    let mut line_start = 0usize;
    for (i, &b) in prefix.iter().enumerate() {
        if b == b'\n' {
            line += 1;
            line_start = i + 1;
        }
    }
    let col = String::from_utf8_lossy(&prefix[line_start..]).chars().count() + 1;
    (line, col)
}

fn summarize_mcp_result(tool_name: &str, structured: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(obj) = structured.as_object() {
        if let Some(pid) = obj.get("projectId").and_then(Value::as_str) {
            parts.push(format!("projectId={pid}"));
        }
        if let Some(path) = obj.get("path").and_then(Value::as_str) {
            parts.push(format!("path={path}"));
        }
        if let (Some(cnt), Some(tot)) = (
            obj.get("count").and_then(Value::as_u64),
            obj.get("total").and_then(Value::as_u64),
        ) {
            parts.push(format!("count={cnt}/{tot}"));
            if obj.get("hasMore").and_then(Value::as_bool) == Some(true) {
                parts.push("hasMore=true".to_string());
            }
        }
        if let Some(dc) = obj.get("diagnosticCount").and_then(Value::as_u64) {
            if let Some(sev) = obj.get("diagnosticsBySeverity").and_then(Value::as_object) {
                let e = sev.get("error").and_then(Value::as_u64).unwrap_or(0);
                let w = sev.get("warning").and_then(Value::as_u64).unwrap_or(0);
                let i = sev.get("info").and_then(Value::as_u64).unwrap_or(0);
                parts.push(format!("diagnostics={dc}(E:{e}/W:{w}/I:{i})"));
            } else {
                parts.push(format!("diagnostics={dc}"));
            }
        }
        if let Some(rc) = obj.get("referenceCount").and_then(Value::as_u64) {
            parts.push(format!("references={rc}"));
        }
        if let Some(props) = obj.get("properties").and_then(Value::as_array) {
            parts.push(format!("properties={}", props.len()));
        }
        if let Some(secs) = obj.get("sections").and_then(Value::as_array) {
            parts.push(format!("sections={}", secs.len()));
        }
        if let Some(acts) = obj.get("actions").and_then(Value::as_array) {
            parts.push(format!("actions={}", acts.len()));
        }
        if let Some(applied) = obj.get("applied").and_then(Value::as_bool) {
            parts.push(format!("applied={applied}"));
        }
        if let Some(found) = obj.get("found").and_then(Value::as_bool) {
            parts.push(format!("found={found}"));
        }
    }
    if parts.is_empty() {
        format!("ok: {tool_name} (详见 structuredContent)")
    } else {
        format!("ok: {tool_name}: {} (详见 structuredContent)", parts.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_initialize_and_tools_list() {
        let server = McpServer {
            projects: HashMap::new(),
            knowledge_db: None,
        };
        let init = server
            .handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "rwmod-mcp-rs");

        let list = server
            .handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
            .unwrap();
        assert!(list["result"]["tools"].as_array().unwrap().len() >= 8);
    }
}
