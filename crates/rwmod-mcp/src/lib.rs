//! 原生 stdio JSON-RPC 2.0 RWMod MCP 服务器（权限感知白名单、零 Node 启动开销）。

use rwmod_core::{
    apply_change_plan, describe_asset_visual, inspect_change_plan, prepare_change_plan,
    query_project_action_timing, query_project_unit_actions, resolve_effective, scan_loaded,
    load_project_config, LoadProjectConfigOptions, LoadedProjectConfig, ProjectIndex, ScanMode,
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

impl McpConfig {
    fn project_paths(&self, base: &Path) -> Result<HashMap<String, PathBuf>, McpError> {
        if self.schema_version != rwmod_schema::SCHEMA_VERSION {
            return Err(McpError::Message(format!("不支持的 MCP 配置版本：{}", self.schema_version)));
        }
        let mut paths = HashMap::new();
        for entry in &self.projects {
            let id = &entry.project_id;
            if !rwmod_schema::is_valid_project_id(id) || entry.config_path.trim().is_empty() {
                return Err(McpError::Message(format!("MCP 白名单项目或路径无效：{id}")));
            }
            if paths.insert(id.clone(), base.join(&entry.config_path)).is_some() {
                return Err(McpError::Message(format!("MCP 项目白名单中存在重复 projectId：{id}")));
            }
        }
        Ok(paths)
    }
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
                let projects = cfg.project_paths(&base_dir)?;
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

    fn resolve_project(&self, project_id: &str) -> Result<LoadedProjectConfig, McpError> {
        let path = self.projects.get(project_id).ok_or_else(|| {
            McpError::Message(format!("项目不在 MCP 白名单中：{project_id}"))
        })?;
        // 每次调用重新核对登记的配置，避免目录被替换或错误回退到父项目。
        let loaded = load_project_config(path, LoadProjectConfigOptions {
            allow_missing: false,
            search_parents: false,
        })?;
        check_project_id(project_id, &loaded.config.project_id)?;
        Ok(loaded)
    }

    fn scan_project(&self, project_id: &str, options: ScanOptions) -> Result<ProjectIndex, McpError> {
        let loaded = self.resolve_project(project_id)?;
        Ok(scan_loaded(loaded, options, None, ScanMode::Full, None)?.0)
    }

    pub fn tool_definitions(&self) -> Value {
        let mut tools = json!([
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
                "name": "get_evidence",
                "description": "按 evidenceId 或 factId 分页读取证据。",
                "inputSchema": {
                    "type":"object","additionalProperties":false,
                    "properties":{"evidenceId":{"type":"string","minLength":1,"maxLength":256},"factId":{"type":"string","minLength":1,"maxLength":512},
                        "limit":{"type":"integer","minimum":1,"maximum":50},"offset":{"type":"integer","minimum":0}},
                    "oneOf":[{"required":["evidenceId"]},{"required":["factId"]}]
                }
            },
            {
                "name": "list_knowledge_sources",
                "description": "按来源类型和再分发范围列出知识来源。",
                "inputSchema": {
                    "type":"object","additionalProperties":false,
                    "properties":{"kind":{"type":"string"},"redistribution":{"enum":["allowed","metadataOnly","localOnly"]},
                        "limit":{"type":"integer","minimum":1,"maximum":50},"offset":{"type":"integer","minimum":0}}
                }
            },
            {
                "name": "compare_knowledge_sources",
                "description": "按 specId 比对各来源的证据、合并事实和冲突。",
                "inputSchema": {
                    "type":"object","additionalProperties":false,
                    "properties":{"specId":{"type":"string","minLength":1,"maxLength":512},
                        "limit":{"type":"integer","minimum":1,"maximum":50},"offset":{"type":"integer","minimum":0}},
                    "required":["specId"]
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
                "name": "project_impact",
                "description": "反查配置声明在可加载单位中的有效值、覆盖来源和 IGNORE。重复声明须提供行号。",
                "inputSchema": {
                    "type":"object", "properties":{
                        "projectId":{"type":"string"}, "path":{"type":"string","maxLength":4096},
                        "section":{"type":"string","maxLength":512}, "key":{"type":"string","maxLength":512},
                        "line":{"type":"integer","minimum":1}, "limit":{"type":"integer","minimum":1,"maximum":50},
                        "offset":{"type":"integer","minimum":0}
                    }, "required":["projectId","path","section","key"]
                }
            },
            {
                "name": "project_batch",
                "description": "在同一份 Rust 快照上按顺序读取 summary、effective、impact、assets、references 和 diagnostics。",
                "inputSchema": {
                    "type":"object","properties":{"projectId":{"type":"string"},"requests":{"type":"array","minItems":1,"maxItems":32,"items":{"type":"object","required":["op"],"properties":{"op":{"enum":["summary","effective","impact","assets","references","diagnostics"]}}}}},
                    "required":["projectId","requests"]
                }
            },
            {
                "name": "project_diagnose",
                "description": "分页查询白名单项目的静态诊断，summary=true 时按严重度和诊断码汇总。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "severity": { "type": "string" },
                        "category": { "type": "string" },
                        "engineFatal": { "type": "boolean" },
                        "summary": { "type": "boolean" },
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
                        "symbolId": { "type": "string" },
                        "path": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 },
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
                        "name": { "type": "string" },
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
                        "symbolId": { "type": "string" },
                        "direction": { "enum": ["incoming", "outgoing", "both"] },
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
                "description": "分页列出白名单项目的素材及视觉元数据。duplicates=true 时按内容查重，返回整组路径和有效引用数。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "projectId": { "type": "string" },
                        "pathPrefix": { "type": "string", "maxLength": 4096 },
                        "query": { "type": "string" },
                        "includeVisual": { "type": "boolean" },
                        "duplicates": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "required": ["projectId"]
                }
            }
        ]);
        for tool in tools.as_array_mut().unwrap() {
            tool["inputSchema"]["additionalProperties"] = json!(false);
        }
        tools
    }

    fn check_input(&self, name: &str, args: &Value) -> Result<(), McpError> {
        static DEFINITIONS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        let tools = DEFINITIONS.get_or_init(|| self.tool_definitions());
        let tool = tools.as_array().unwrap().iter()
            .find(|tool| tool["name"] == name)
            .ok_or_else(|| McpError::Message(format!("未知 MCP 工具：{name}")))?;
        let schema = &tool["inputSchema"];
        let fields = args.as_object().ok_or_else(|| McpError::Message("工具参数必须是对象".into()))?;
        for key in schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if !fields.contains_key(key) {
                return Err(McpError::Message(format!("缺少 {key} 参数")));
            }
        }
        for (key, value) in fields {
            let rule = schema["properties"].get(key)
                .ok_or_else(|| McpError::Message(format!("{name} 不接受参数 {key}")))?;
            let valid = match rule["type"].as_str() {
                Some("string") => value.as_str().is_some_and(|s| !s.trim().is_empty() &&
                    rule["maxLength"].as_u64().is_none_or(|max| s.encode_utf16().count() <= max as usize)),
                Some("integer") => value.as_u64().is_some_and(|n| n >= rule["minimum"].as_u64().unwrap_or(0)
                    && n <= rule["maximum"].as_u64().unwrap_or(i32::MAX as u64)),
                Some("number") => value.is_number(),
                Some("boolean") => value.is_boolean(),
                Some("array") => value.is_array(),
                Some("object") => value.is_object(),
                _ => true,
            };
            if !valid || rule["enum"].as_array().is_some_and(|values| !values.contains(value)) {
                return Err(McpError::Message(format!("{name} 参数无效：{key}")));
            }
        }
        Ok(())
    }

    pub fn call_tool(&self, name: &str, args: &Value) -> Result<Value, McpError> {
        self.check_input(name, args)?;
        match name {
            "search_knowledge" | "get_fact" | "get_evidence" | "list_knowledge_sources" | "compare_knowledge_sources" => {
                let mut request = args.clone();
                let object = request.as_object_mut().ok_or_else(|| McpError::Message("知识库参数必须是对象".into()))?;
                if object.insert("op".into(),json!(name)).is_some() {
                    return Err(McpError::Message("知识库查询不接受 op 参数".into()));
                }
                for (key, max) in [("query", 512), ("specId", 512), ("factId", 512), ("evidenceId", 256)] {
                    if let Some(value) = object.get_mut(key) {
                        let text = value.as_str().unwrap_or_default().trim();
                        if text.is_empty() || text.encode_utf16().count() > max {
                            return Err(McpError::Message(format!("{key} 的长度必须为 1 到 {max}")));
                        }
                        *value = json!(text);
                    }
                }
                Ok(self.open_kb()?.query(serde_json::from_value(request)?)?)
            }
            "project_summary" | "project_batch" | "project_diagnose" | "list_assets" | "find_references" | "inspect_symbol" => {
                let pid = args["projectId"].as_str().ok_or_else(||McpError::Message("缺少 projectId 参数".into()))?;
                let idx = self.scan_project(pid, ScanOptions::default())?;
                Ok(match name {
                    "project_summary" => {
                        let mut result=rwmod_core::project_summary(&idx);
                        result["configPath"]=json!(idx.config_path);
                        result["modRoot"]=json!(idx.root);
                        result
                    }
                    "project_batch"=>rwmod_core::query_batch(&idx,&args["requests"])?,
                    "project_diagnose"=>rwmod_core::query_diagnostics(&idx,serde_json::from_value(args.clone())?)?,
                    "list_assets" => rwmod_core::query_assets(&idx, asset_query(args)?)?,
                    "find_references"=>rwmod_core::ReferencePages::default().query(&idx,serde_json::from_value(args.clone())?)?,
                    _=>rwmod_core::query_symbols(&idx,serde_json::from_value(args.clone())?)?,
                })
            }
            "project_impact" => {
                let mut input = args.clone();
                let pid = input.as_object_mut().and_then(|obj| obj.remove("projectId"));
                let pid = pid.as_ref().and_then(Value::as_str)
                    .ok_or_else(|| McpError::Message("缺少 projectId 参数".into()))?;
                let loaded = self.resolve_project(pid)?;
                let index = scan_loaded(loaded, ScanOptions::default(), None, ScanMode::Inheritance, None)?.0;
                Ok(rwmod_core::query_impact(&index, &input)?)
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
                let idx = self.scan_project(
                    pid,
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
                let idx = self.scan_project(pid, ScanOptions::default())?;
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
                let idx = self.scan_project(pid, ScanOptions::default())?;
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
                check_project_id(pid, &plan.project_id)?;
                let loaded = self.resolve_project(pid)?;
                let res = apply_change_plan(&loaded.config_path, &plan, auth)?;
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
                let idx = self.scan_project(pid, ScanOptions::default())?;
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
                let idx = self.scan_project(pid, ScanOptions::default())?;
                Ok(describe_asset_visual(
                    &idx,
                    path,
                    tile_size,
                    global_scale,
                    max_refs,
                )?)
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

fn check_project_id(requested: &str, actual: &str) -> Result<(), McpError> {
    if requested != actual {
        return Err(McpError::Message(format!("项目标识与白名单不一致：请求 {requested}，实际 {actual}")));
    }
    Ok(())
}

fn asset_query(args: &Value) -> Result<rwmod_core::AssetQuery, McpError> {
    Ok(rwmod_core::AssetQuery {
        prefix: args["pathPrefix"].as_str().map(str::to_owned),
        visual: args["includeVisual"] == true,
        limit: Some(args["limit"].as_u64().unwrap_or(10) as usize),
        ..serde_json::from_value(args.clone())?
    })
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
    fn duplicate_and_mismatched_project_ids_are_rejected() {
        let config: McpConfig = serde_json::from_value(json!({
            "schemaVersion": rwmod_schema::SCHEMA_VERSION,
            "projects": [{"projectId":"a","configPath":"a.json"},{"projectId":"a","configPath":"b.json"}]
        })).unwrap();
        assert!(config.project_paths(Path::new(".")).is_err());
        assert!(check_project_id("a", "b").is_err());
        assert!(check_project_id("a", "a").is_ok());
    }

    #[test]
    fn mcp_asset_filters_and_write_arguments_are_strict() {
        let server = McpServer { projects: HashMap::new(), knowledge_db: None };
        let args = json!({"projectId":"test","pathPrefix":"素材/","includeVisual":true,"duplicates":true});
        server.check_input("list_assets", &args).unwrap();
        let query = asset_query(&args).unwrap();
        assert_eq!(query.prefix.as_deref(), Some("素材/"));
        assert!(query.visual && query.duplicates);
        assert_eq!(query.limit, Some(10));
        assert!(server.check_input("list_assets", &json!({"projectId":"test","prefix":"bad"})).is_err());
        assert!(server.check_input("list_assets", &json!({"projectId":"test","includeVisual":"true"})).is_err());
        assert!(server.check_input("apply_change_plan", &json!({"projectId":"test","plan":{},"dryRun":true})).is_err());
        assert!(server.check_input("apply_change_plan", &json!({"projectId":"test"})).is_err());
    }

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
