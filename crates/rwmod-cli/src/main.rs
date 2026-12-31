//! RWMod 原生单二进制 CLI（零 Node.js 依赖、毫秒级冷启动、统一 JSON 信封输出）。

use rwmod_core::{
    apply_change_plan, default_simulator_local_config_path, describe_asset_visual,
    diff_project_indexes, initialize_project_config, inspect_change_plan, link_simulator_home,
    link_simulator_source, list_history, list_simulator_sessions, load_simulator_local_config,
    pack_project, prepare_change_plan, query_project_action_timing, query_project_unit_actions,
    resolve_change_plan_output, resolve_effective, restore_history, save_change_plan, scan_project,
    ApplyChangeResult, EffectiveIndex, EffectiveLookups, ProjectUnitActionsQuery, ScanOptions,
    DEFAULT_TILE_SIZE_PX,
};
use rwmod_kb::{resolve_official_knowledge_paths, KnowledgeQuery, KnowledgeStore};
use rwmod_mcp::McpServer;
use rwmod_schema::{canonical_json, ChangeOperation, ChangePlan, SCHEMA_VERSION};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(Debug)]
enum CliError {
    Usage(String),
    Runtime(String, String),
    ChangeApply(ApplyChangeResult),
}

struct ParsedArgs {
    positionals: Vec<String>,
    options: HashMap<String, Vec<String>>,
    flags: HashSet<String>,
}

impl ParsedArgs {
    fn parse(raw: &[String]) -> Self {
        let mut positionals = Vec::new();
        let mut options: HashMap<String, Vec<String>> = HashMap::new();
        let mut flags = HashSet::new();
        let mut i = 0;
        let boolean_flags = [
            "json",
            "help",
            "h",
            "visual",
            "duplicates",
            "summary",
            "include-external",
            "preview-only",
            "full-plan",
            "sections-only",
            "full",
            "all",
            "timing",
        ];

        while i < raw.len() {
            let arg = &raw[i];
            if arg == "-h" || arg == "--help" {
                flags.insert("help".to_string());
                i += 1;
                continue;
            }
            if let Some(rest) = arg.strip_prefix("--") {
                if let Some((k, v)) = rest.split_once('=') {
                    options
                        .entry(k.to_string())
                        .or_default()
                        .push(v.to_string());
                    i += 1;
                    continue;
                }
                if boolean_flags.contains(&rest) {
                    flags.insert(rest.to_string());
                    i += 1;
                    continue;
                }
                if i + 1 < raw.len() && !raw[i + 1].starts_with("--") {
                    options
                        .entry(rest.to_string())
                        .or_default()
                        .push(raw[i + 1].clone());
                    i += 2;
                    continue;
                }
                flags.insert(rest.to_string());
                i += 1;
                continue;
            }
            positionals.push(arg.clone());
            i += 1;
        }
        Self {
            positionals,
            options,
            flags,
        }
    }

    fn opt(&self, name: &str) -> Option<&str> {
        self.options
            .get(name)
            .and_then(|v| v.last())
            .map(String::as_str)
    }

    fn opt_usize(&self, name: &str, default: usize) -> Result<usize, CliError> {
        match self.opt(name) {
            None => Ok(default),
            Some(v) => v
                .parse::<usize>()
                .map_err(|_| CliError::Usage(format!("--{name} 必须是非负整数"))),
        }
    }
}

fn help_catalog() -> Value {
    json!({
        "search": { "usage": "rwmod search [query] [--query <text>] [--database <file>] [--status <status>] [--limit <1..50>] [--offset <n>]", "summary": "搜索 RWMod 规范事实。" },
        "get": { "usage": "rwmod get [specId | --spec-id <id> | --evidence-id <id> | --fact-id <id>] [--database <file>] [--limit <1..50>] [--offset <n>]", "summary": "按稳定 ID 读取事实或证据。" },
        "kb check": { "usage": "rwmod kb check [--database <file>]", "summary": "检查只读知识库完整性、版本和记录统计。个人库与配方使用 node rwmod.mjs kb。" },
        "project init": { "usage": "rwmod project init [--project <path>] [--id <projectId>]", "summary": "创建项目配置，已有配置直接返回。" },
        "project batch": { "usage": "rwmod project batch --requests <file.json|-> [--project <path>]", "summary": "一次读取 1..32 个项目摘要、诊断、素材、有效值、属性影响和引用请求。" },
        "project summary": { "usage": "rwmod project summary [--project <path>]", "summary": "并行扫描项目并返回哈希与统计摘要。" },
        "project scan": { "usage": "rwmod project scan [--project <path>]", "summary": "扫描项目并返回完整静态索引。" },
        "project diagnose": { "usage": "rwmod project diagnose [--project <path>] [--severity <level>] [--category <category>] [--code <code>] [--path <file>] [--engine-fatal <true|false>] [--summary] [--limit <1..50>] [--offset <n>]", "summary": "分页读取静态诊断，--summary 按严重度和诊断码汇总。" },
        "project impact": { "usage": "rwmod project impact --path <ini|template> --section <name> --key <key> [--line <n>] [--limit <1..50>] [--offset <n>] [--project <path>]", "summary": "反查单条声明在可加载单位中生效、被覆盖或被忽略的位置。重名声明用 --line 定位。" },
        "project effective": { "usage": "rwmod project effective --path <ini> [--section <name>] [--sections-only | --full] [--project <path>]", "summary": "解析 copyFrom、all-units.template 与静态宏后的有效值。" },
        "project refs": { "usage": "rwmod project refs [--project <path>] [--symbol-id <id>] [--direction <incoming|outgoing|both>] [--path <file>] [--target <text>] [--kind <kind>] [--include-external] [--limit <1..50>] [--offset <n>]", "summary": "查询符号和文件引用。" },
        "project assets": { "usage": "rwmod project assets [--project <path>] [--prefix <path>] [--query <text>] [--visual] [--duplicates] [--limit <1..50>] [--offset <n>]", "summary": "分页列出素材，--duplicates 按内容查重，--visual 附加图像尺寸和帧数。" },
        "project asset-visual": { "usage": "rwmod project asset-visual --path <asset> [--project <path>] [--tile-size <n>] [--global-scale <n>] [--max-references <1..1000>]", "summary": "检查指定素材的像素尺寸、图集帧数与各引用处显示尺寸。" },
        "project unit-actions": { "usage": "rwmod project unit-actions [--project <path>] [--path <ini> | --name <unit> | --symbol-id <id>] [--action <sel>] [--timing] [--limit <n>] [--offset <n>]", "summary": "查询单位的静态行动目录、可建造列表或自动触发定时分析。" },
        "project diff": { "usage": "rwmod project diff --before <path> [--project <path>]", "summary": "对比两个项目快照的文件、素材、符号、引用、诊断与有效继承属性差异。" },
        "change plan": { "usage": "rwmod change plan --operations <json> --intent <text> [--project <path>] [--explicit-action <a,b>] [--output <json>] [--preview-only] [--full-plan]", "summary": "预演候选文件并校验知识约束与新增诊断，返回计划路径与哈希。" },
        "change inspect": { "usage": "rwmod change inspect --plan <json> [--project <path>] [--path <file>] [--section <name>]", "summary": "查看变更计划的文件哈希、有效继承属性变化与诊断增减。" },
        "change apply": { "usage": "rwmod change apply --plan <json> [--project <path>] [--authorize-write <planHash>]", "summary": "校验计划、知识门禁和项目基线后事务式应用变更并创建历史快照。" },
        "history list": { "usage": "rwmod history list [--project <path>]", "summary": "列出受控变更历史事务。" },
        "history restore": { "usage": "rwmod history restore --transaction-id <id> [--project <path>]", "summary": "按历史事务快照恢复文件。" },
        "pack": { "usage": "rwmod pack [--project <path>] [--output <file>]", "summary": "生成确定性 ZIP 与 .rwmod 发布包。" },
        "sim status": { "usage": "rwmod sim status [--project <path>] [--local-config <file>]", "summary": "查看本机仿真器登记状态和活动会话。" },
        "sim link": { "usage": "rwmod sim link <dir> [--local-config <file>]", "summary": "登记便携版原版 1.15 仿真器目录。" },
        "sim source-link": { "usage": "rwmod sim source-link <dir> [--dependency-id <id>] [--local-config <file>]", "summary": "登记源码项目或工作目录模组来源。" },
        "sim list": { "usage": "rwmod sim list [--project <path>]", "summary": "列出当前项目已登记的仿真会话。" },
        "mcp stdio": { "usage": "rwmod mcp stdio [--config <rwmod.mcp.json>]", "summary": "启动原生 stdio JSON-RPC 2.0 RWMod MCP 服务器。" }
    })
}

fn open_kb(args: &ParsedArgs) -> Result<(KnowledgeStore, PathBuf), CliError> {
    let explicit = args.opt("database").map(Path::new);
    let paths = resolve_official_knowledge_paths(None, explicit)
        .map_err(|e| CliError::Runtime("RWMOD_KB_ERROR".to_string(), e.to_string()))?;
    let store = KnowledgeStore::open(&paths.database_path)
        .map_err(|e| CliError::Runtime("RWMOD_KB_ERROR".to_string(), e.to_string()))?;
    Ok((store, paths.database_path))
}

fn summarize_project_json(idx: &rwmod_core::ProjectIndex) -> Value {
    let mut summary=rwmod_core::project_summary(idx);
    summary["configPath"]=json!(idx.config_path);
    summary["projectRoot"]=json!(idx.config_path.parent());
    summary["modRoot"]=json!(idx.root);
    summary
}

fn compact_effective_json(res: &rwmod_core::EffectiveResult, sections_only: bool, full: bool) -> Value {
    if sections_only {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for p in &res.properties {
            *counts.entry(p.section.as_str()).or_insert(0) += 1;
        }
        let order_idx: HashMap<&str, usize> = res
            .inheritance_order
            .iter()
            .enumerate()
            .map(|(i, p)| (p.as_str(), i))
            .collect();
        let secs: Vec<Value> = res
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
        return json!({
            "path": res.path,
            "loadable": res.loadable,
            "inheritanceOrder": res.inheritance_order,
            "sectionCount": res.sections.len(),
            "propertyCount": res.properties.len(),
            "sections": secs,
            "diagnostics": res.diagnostics,
        });
    }
    if full {
        return serde_json::to_value(res).unwrap();
    }
    let props: Vec<Value> = res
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
    json!({
        "path": res.path,
        "loadable": res.loadable,
        "inheritanceOrder": res.inheritance_order,
        "sections": res.sections,
        "properties": props,
        "diagnostics": res.diagnostics,
    })
}

fn compact_unit_actions_json(
    res: &rwmod_core::ProjectUnitActionsResult,
    kind: Option<&str>,
    search: Option<&str>,
    limit: Option<usize>,
    offset: usize,
) -> Value {
    let search_l = search.map(|s| s.to_lowercase());
    let filtered: Vec<_> = res
        .actions
        .iter()
        .filter(|a| {
            if let Some(k) = kind {
                if a.kind != k {
                    return false;
                }
            }
            if let Some(ref s) = search_l {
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
    Value::Object(out)
}

fn compact_timing_json(mut val: Value) -> Value {
    let Some(timing) = val.get_mut("timing").and_then(Value::as_object_mut) else {
        return val;
    };
    let mut ref_values: HashMap<usize, HashSet<String>> = HashMap::new();
    if let Some(items) = timing.get_mut("items").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            let Some(item_obj) = item.as_object_mut() else {
                continue;
            };
            if let Some(defs) = item_obj.get_mut("defaults").and_then(Value::as_object_mut) {
                for def in defs.values_mut() {
                    if let Some(dobj) = def.as_object_mut() {
                        if let (Some(src), Some(v)) = (
                            dobj.get("source").and_then(Value::as_u64).map(|x| x as usize),
                            dobj.get("value").and_then(Value::as_str),
                        ) {
                            ref_values.entry(src).or_default().insert(v.to_string());
                        }
                        if dobj.get("source").is_some_and(Value::is_null) {
                            dobj.remove("source");
                        }
                        if dobj.get("updateSource").is_some_and(Value::is_null) {
                            dobj.remove("updateSource");
                        }
                    }
                }
            }
            if let Some(acts) = item_obj.get_mut("actions").and_then(Value::as_array_mut) {
                for act in acts.iter_mut() {
                    let Some(aobj) = act.as_object_mut() else {
                        continue;
                    };
                    if let Some(fields) = aobj.get("fields").and_then(Value::as_object) {
                        for fv in fields.values() {
                            if let (Some(src), Some(v)) = (
                                fv.get("source").and_then(Value::as_u64).map(|x| x as usize),
                                fv.get("value").and_then(Value::as_str),
                            ) {
                                ref_values.entry(src).or_default().insert(v.to_string());
                            }
                        }
                    }
                    if aobj
                        .get("gates")
                        .and_then(Value::as_array)
                        .is_some_and(Vec::is_empty)
                    {
                        aobj.remove("gates");
                    }
                    if let Some(chk) = aobj.get("check").and_then(Value::as_object) {
                        let is_def = chk.get("origin").and_then(Value::as_str) == Some("engineDefault")
                            && chk.get("scope").and_then(Value::as_str) == Some("unitDefault")
                            && chk.get("conditionLiteral").is_none_or(Value::is_null)
                            && chk.get("source").is_none_or(Value::is_null);
                        if is_def {
                            let slim = json!({
                                "intervalTicks": chk.get("intervalTicks").cloned().unwrap_or(Value::Null),
                                "value": chk.get("value").cloned().unwrap_or(Value::Null),
                            });
                            aobj.insert("check".to_string(), slim);
                        }
                    }
                }
            }
        }
    }
    if let Some(sources) = timing.get_mut("sources").and_then(Value::as_array_mut) {
        for (idx, src) in sources.iter_mut().enumerate() {
            if let Some(sobj) = src.as_object_mut() {
                if let Some(rv) = sobj.get("rawValue").and_then(Value::as_str) {
                    if let Some(vals) = ref_values.get(&idx) {
                        if vals.len() == 1 && vals.contains(rv) {
                            sobj.remove("rawValue");
                        }
                    }
                }
            }
        }
    }
    val
}

fn compact_plan_summary_json(plan: &ChangePlan, saved_output: Option<String>, preview_only: bool) -> Value {
    let mut err = 0usize;
    let mut warn = 0usize;
    let mut info = 0usize;
    for d in &plan.baseline_diagnostics {
        match d.severity {
            rwmod_schema::DiagnosticSeverity::Error => err += 1,
            rwmod_schema::DiagnosticSeverity::Warning => warn += 1,
            rwmod_schema::DiagnosticSeverity::Info => info += 1,
        }
    }
    let mut out = serde_json::Map::new();
    if preview_only {
        out.insert("previewOnly".to_string(), json!(true));
    }
    if let Some(path) = saved_output {
        out.insert("output".to_string(), json!(path));
    }
    out.insert("planId".to_string(), json!(plan.plan_id));
    out.insert("projectId".to_string(), json!(plan.project_id));
    out.insert("planHash".to_string(), json!(plan.plan_hash));
    out.insert("baseProjectHash".to_string(), json!(plan.base_project_hash));
    out.insert("createdAt".to_string(), json!(plan.created_at));
    out.insert("intent".to_string(), json!(plan.intent));
    out.insert("operationCount".to_string(), json!(plan.operations.len()));
    out.insert("operations".to_string(), json!(plan.operations));
    out.insert(
        "baselineDiagnosticCount".to_string(),
        json!(plan.baseline_diagnostics.len()),
    );
    out.insert(
        "baselineDiagnosticsBySeverity".to_string(),
        json!({ "error": err, "warning": warn, "info": info }),
    );
    if let Some(preflight) = plan.metadata.get("preflight") {
        out.insert("preflight".to_string(), preflight.clone());
    }
    let rest_meta: BTreeMap<_, _> = plan
        .metadata
        .iter()
        .filter(|(k, _)| k.as_str() != "preflight")
        .collect();
    if !rest_meta.is_empty() {
        out.insert("metadata".to_string(), json!(rest_meta));
    }
    Value::Object(out)
}

fn project_path(args: &ParsedArgs) -> PathBuf {
    args.opt("project")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn check_args(command: &str, sub: Option<&str>, args: &ParsedArgs) -> Result<(), CliError> {
    let (values, flags, max_pos): (&[&str], &[&str], usize) = match (command, sub) {
        ("search", _) => (&["database", "query", "status", "limit", "offset"], &[], usize::MAX),
        ("get", _) => (&["database", "spec-id", "evidence-id", "fact-id", "limit", "offset"], &[], 1),
        ("kb", Some("check")) => (&["database"], &[], 0),
        ("project", Some("init")) => (&["project", "id"], &[], 0),
        ("project", Some("summary" | "scan")) | ("history" | "sim", Some("list")) => (&["project"], &[], 0),
        ("project", Some("diagnose")) => (&["project", "path", "severity", "category", "engine-fatal", "code", "limit", "offset"], &["summary"], 0),
        ("project", Some("assets")) => (&["project", "prefix", "query", "limit", "offset"], &["visual", "duplicates"], 0),
        ("project", Some("refs")) => (&["project", "symbol-id", "direction", "target", "path", "kind", "limit", "offset"], &["include-external"], 0),
        ("project", Some("impact")) => (&["project", "path", "section", "key", "line", "limit", "offset"], &[], 0),
        ("project", Some("effective")) => (&["project", "path", "section"], &["full", "sections-only"], 1),
        ("project", Some("asset-visual")) => (&["project", "path", "tile-size", "global-scale", "max-references"], &[], 1),
        ("project", Some("unit-actions")) if args.flags.contains("timing") => (
            &["project", "path", "paths", "unit-name", "name", "symbol-id", "action", "limit", "offset"], &["timing", "full"], 0,
        ),
        ("project", Some("unit-actions")) => (
            &["project", "path", "unit-name", "name", "symbol-id", "action", "kind", "search", "limit", "offset"], &["full"], 0,
        ),
        ("project", Some("diff")) => (&["project", "before", "after"], &[], 0),
        ("project", Some("batch")) => (&["project", "requests"], &[], 0),
        ("change", Some("plan")) => (&["project", "operations", "intent", "explicit-action", "output"], &["preview-only", "full-plan"], 0),
        ("change", Some("inspect")) => (&["project", "plan", "path", "section"], &[], 0),
        ("change", Some("apply")) => (&["project", "plan", "authorize-write"], &[], 0),
        ("history", Some("restore")) => (&["project", "transaction-id"], &[], 0),
        ("pack", _) => (&["project", "output"], &[], 0),
        ("sim", Some("status")) => (&["project", "local-config"], &[], 0),
        ("sim", Some("link")) => (&["local-config"], &[], 1),
        ("sim", Some("source-link")) => (&["local-config", "dependency-id"], &[], 1),
        ("mcp", Some("stdio")) => (&["config"], &[], 0),
        _ => return Ok(()),
    };
    for (name, inputs) in &args.options {
        if !values.contains(&name.as_str()) {
            return Err(CliError::Usage(format!("未知选项或标志不接受值：--{name}")));
        }
        if inputs.iter().any(|v| v.trim().is_empty()) {
            return Err(CliError::Usage(format!("选项缺少值：--{name}")));
        }
        let repeatable = name == "explicit-action"
            || (name == "path" && sub == Some("unit-actions") && args.flags.contains("timing"));
        if inputs.len() > 1 && !repeatable {
            return Err(CliError::Usage(format!("选项重复：--{name}")));
        }
    }
    for name in &args.flags {
        if !flags.contains(&name.as_str()) {
            let reason = if values.contains(&name.as_str()) { "选项缺少值" } else { "未知标志" };
            return Err(CliError::Usage(format!("{reason}：--{name}")));
        }
    }
    if args.positionals.len() > max_pos {
        return Err(CliError::Usage("命令有多余的位置参数".into()));
    }
    if args.opt("severity").is_some_and(|s| !matches!(s,"info"|"warning"|"error")) {
        return Err(CliError::Usage("--severity 必须为 info、warning、error".into()));
    }
    if args.opt("category").is_some_and(|s| !matches!(s,"syntax"|"type"|"reference"|"asset"|"security"|"compatibility"|"probe")) {
        return Err(CliError::Usage("诊断类别无效".into()));
    }
    Ok(())
}

fn dispatch(command: &str, sub: Option<&str>, args: &ParsedArgs) -> Result<Value, CliError> {
    check_args(command, sub, args)?;
    match command {
        "help" => {
            let catalog = help_catalog();
            if let Some(topic) = sub {
                if let Some(entry) = catalog.get(topic) {
                    return Ok(entry.clone());
                }
                return Err(CliError::Usage(format!("未知帮助主题：{topic}")));
            }
            Ok(catalog)
        }
        "search" | "get" => {
            let limit = Some(args.opt_usize("limit", 10)?);
            let offset = Some(args.opt_usize("offset", 0)?);
            let request = if command == "search" {
                let query = args.opt("query").map(str::to_owned).unwrap_or_else(|| args.positionals.join(" "));
                if query.trim().is_empty() { return Err(CliError::Usage("search 必须提供查询词或 --query".into())); }
                KnowledgeQuery::SearchKnowledge { query, status:args.opt("status").map(str::to_owned), limit, offset }
            } else if args.opt("evidence-id").is_some() || args.opt("fact-id").is_some() {
                if args.opt("evidence-id").is_some() && args.opt("fact-id").is_some() {
                    return Err(CliError::Usage("--evidence-id 与 --fact-id 只能提供一个".into()));
                }
                KnowledgeQuery::GetEvidence { evidence_id:args.opt("evidence-id").map(str::to_owned),
                    fact_id:args.opt("fact-id").map(str::to_owned), limit, offset }
            } else {
                let spec_id = args.opt("spec-id").or_else(|| args.positionals.first().map(String::as_str))
                    .ok_or_else(|| CliError::Usage("get 必须提供 specId、--spec-id、--fact-id 或 --evidence-id".into()))?;
                KnowledgeQuery::GetFact { spec_id:spec_id.to_owned() }
            };
            open_kb(args)?.0.query(request).map_err(|e| CliError::Runtime("RWMOD_KB_ERROR".into(),e.to_string()))
        }
        "kb" => match sub {
            Some("check") => {
                let (store, db_path) = open_kb(args)?;
                let ok = store
                    .quick_check()
                    .map_err(|e| CliError::Runtime("RWMOD_KB_ERROR".to_string(), e.to_string()))?;
                let counts = store
                    .counts()
                    .map_err(|e| CliError::Runtime("RWMOD_KB_ERROR".to_string(), e.to_string()))?;
                Ok(json!({
                    "database": db_path.to_string_lossy(),
                    "integrityOk": ok,
                    "counts": counts,
                }))
            }
            _ => Err(CliError::Usage("原生 kb 支持 check。个人库和配方请使用 node rwmod.mjs kb".to_string())),
        },
        "project" => {
            let proj = project_path(args);
            match sub {
                Some("init") => {
                    let loaded = initialize_project_config(&proj, args.opt("id"))
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(json!({
                        "projectId": loaded.config.project_id,
                        "configPath": loaded.config_path.to_string_lossy(),
                        "root": loaded.root.to_string_lossy(),
                        "initialized": loaded.initialized.unwrap_or(false),
                    }))
                }
                Some("impact") => {
                    let mut input = json!({"limit":args.opt_usize("limit",10)?,"offset":args.opt_usize("offset",0)?});
                    for key in ["path", "section", "key"] {
                        input[key] = json!(args.opt(key).ok_or_else(|| CliError::Usage(format!("project impact 需要 --{key}")))?);
                    }
                    if args.opt("line").is_some() { input["line"] = json!(args.opt_usize("line", 0)?); }
                    let loaded = rwmod_core::load_project_config(&proj, rwmod_core::LoadProjectConfigOptions { allow_missing: true, search_parents: true })
                        .map_err(|e| CliError::Runtime(e.code().into(), e.to_string()))?;
                    let idx = rwmod_core::scan_loaded(loaded, ScanOptions::default(), None, rwmod_core::ScanMode::Inheritance, None)
                        .map_err(|e| CliError::Runtime(e.code().into(), e.to_string()))?.0;
                    rwmod_core::query_impact(&idx, &input).map_err(|e| CliError::Usage(e.to_string()))
                }
                Some("batch") => {
                    use std::io::Read;
                    let file=args.opt("requests").ok_or_else(||CliError::Usage("project batch 需要 --requests <JSON 数组文件>".into()))?;
                    let input:Box<dyn Read>=if file=="-" {Box::new(std::io::stdin())}else{
                        Box::new(std::fs::File::open(file).map_err(|e|CliError::Runtime("RWMOD_IO_ERROR".into(),e.to_string()))?)
                    };
                    let mut data=Vec::new();
                    input.take(1_048_577).read_to_end(&mut data).map_err(|e|CliError::Runtime("RWMOD_IO_ERROR".into(),e.to_string()))?;
                    if data.len()>1_048_576 {return Err(CliError::Usage("批量输入超过 1 MiB".into()));}
                    let requests=serde_json::from_slice(data.strip_prefix(&[239,187,191]).unwrap_or(&data))
                        .map_err(|e|CliError::Usage(format!("批量请求 JSON 无效：{e}")))?;
                    let idx=scan_project(&proj,ScanOptions::default()).map_err(|e|CliError::Runtime(e.code().into(),e.to_string()))?;
                    rwmod_core::query_batch(&idx,&requests).map_err(|e|CliError::Usage(e.to_string()))
                }
                Some("summary") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(summarize_project_json(&idx))
                }
                Some("scan") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let config_summaries: Vec<Value> = idx
                        .config_files
                        .iter()
                        .map(|f| {
                            json!({
                                "path": f.path,
                                "contentHash": f.content_hash,
                                "size": f.size,
                                "nodeCount": f.document.nodes.len(),
                                "issueCount": f.document.issues.len(),
                            })
                        })
                        .collect();
                    Ok(json!({
                        "config": idx.config,
                        "configPath": idx.config_path.to_string_lossy(),
                        "root": idx.root.to_string_lossy(),
                        "projectHash": idx.project_hash,
                        "configFiles": config_summaries,
                        "assets": idx.assets,
                        "symbols": idx.symbols,
                        "references": idx.references,
                        "diagnostics": idx.diagnostics,
                    }))
                }
                Some("diagnose") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let engine_fatal = match args.opt("engine-fatal") {
                        None if !args.flags.contains("engine-fatal") => None,
                        Some("true") => Some(true),
                        Some("false") => Some(false),
                        _ => return Err(CliError::Usage("--engine-fatal 必须为 true 或 false".into())),
                    };
                    let query = rwmod_core::DiagnosticQuery {
                        severity: args.opt("severity").map(str::to_owned),
                        category: args.opt("category").map(str::to_owned),
                        code: args.opt("code").map(str::to_owned),
                        path: args.opt("path").map(str::to_owned),
                        engine_fatal,
                        summary: args.flags.contains("summary"),
                        limit: Some(args.opt_usize("limit", 10)?),
                        offset: args.opt_usize("offset", 0)?,
                    };
                    rwmod_core::query_diagnostics(&idx, query)
                        .map_err(|e| CliError::Usage(e.to_string()))
                }
                Some("effective") => {
                    let path = args
                        .opt("path")
                        .or_else(|| args.positionals.first().map(String::as_str))
                        .ok_or_else(|| CliError::Usage("project effective 必须提供 --path".to_string()))?;
                    let section = args.opt("section");
                    let idx = scan_project(
                        &proj,
                        ScanOptions {
                            include_orphan_asset_diagnostics: false,
                        },
                    )
                    .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let eff_idx = EffectiveIndex {
                        config: &idx.config,
                        config_files: &idx.config_files,
                        references: &idx.references,
                    };
                    let lookups = EffectiveLookups::build(&eff_idx);
                    let res = resolve_effective(&eff_idx, &lookups, path, section)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(compact_effective_json(
                        &res,
                        args.flags.contains("sections-only"),
                        args.flags.contains("full"),
                    ))
                }
                Some("refs") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let query=rwmod_core::ReferenceQuery{
                        symbol_id:args.opt("symbol-id").map(str::to_owned),
                        direction:args.opt("direction").map(str::to_owned),
                        path:args.opt("path").map(str::to_owned),
                        kind:args.opt("kind").map(str::to_owned),
                        target:args.opt("target").map(str::to_owned),
                        include_external:args.flags.contains("include-external"),
                        limit:Some(args.opt_usize("limit",10)?),
                        offset:args.opt_usize("offset",0)?,
                    };
                    rwmod_core::ReferencePages::default().query(&idx,query).map_err(|e|CliError::Usage(e.to_string()))
                }
                Some("assets") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let query = rwmod_core::AssetQuery {
                        prefix: args.opt("prefix").map(str::to_owned),
                        query: args.opt("query").map(str::to_owned),
                        visual: args.flags.contains("visual"),
                        duplicates: args.flags.contains("duplicates"),
                        limit: Some(args.opt_usize("limit", 10)?),
                        offset: args.opt_usize("offset", 0)?,
                    };
                    rwmod_core::query_assets(&idx, query)
                        .map_err(|e| CliError::Usage(e.to_string()))
                }
                Some("asset-visual") => {
                    let asset_path = args
                        .opt("path")
                        .or_else(|| args.positionals.first().map(String::as_str))
                        .ok_or_else(|| {
                            CliError::Usage("project asset-visual 必须提供 --path".to_string())
                        })?;
                    let tile_size = match args.opt("tile-size") {
                        None => DEFAULT_TILE_SIZE_PX,
                        Some(v) => v
                            .parse::<f64>()
                            .map_err(|_| CliError::Usage("--tile-size 必须是正数".to_string()))?,
                    };
                    let global_scale = match args.opt("global-scale") {
                        None => 1.0,
                        Some(v) => v
                            .parse::<f64>()
                            .map_err(|_| CliError::Usage("--global-scale 必须是正数".to_string()))?,
                    };
                    let max_refs = args.opt_usize("max-references", 20)?;
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    describe_asset_visual(&idx, asset_path, tile_size, global_scale, max_refs)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))
                }
                Some("unit-actions") => {
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let paths = args.options.get("path").filter(|paths| paths.len() > 1);
                    let q = ProjectUnitActionsQuery {
                        path: args.opt("path").filter(|_| paths.is_none()).map(str::to_string),
                        unit_name: args.opt("unit-name").map(str::to_string),
                        name: args.opt("name").map(str::to_string),
                        symbol_id: args.opt("symbol-id").map(str::to_string),
                        action: args.opt("action").map(str::to_string),
                    };
                    if args.flags.contains("timing") {
                        if args.opt("paths").is_some() && args.opt("path").is_some() {
                            return Err(CliError::Usage("不能同时使用 --path 和 --paths".into()));
                        }
                        let paths_opt: Option<Vec<String>> = args.opt("paths").map(|s| {
                            s.split(',')
                                .map(str::trim)
                                .filter(|p| !p.is_empty())
                                .map(str::to_string)
                                .collect()
                        });
                        let limit = args.opt_usize("limit", 10)?;
                        let offset = args.opt_usize("offset", 0)?;
                        if !(1..=50).contains(&limit) || offset > i32::MAX as usize {
                            return Err(CliError::Usage("行动计时查询需要 limit 1..50、offset 0..2147483647".into()));
                        }
                        let raw_timing = query_project_action_timing(
                            &idx,
                            &q,
                            paths.or(paths_opt.as_ref()).map(Vec::as_slice),
                            limit,
                            offset,
                        )
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                        if args.flags.contains("full") {
                            Ok(raw_timing)
                        } else {
                            Ok(compact_timing_json(raw_timing))
                        }
                    } else {
                        let res = query_project_unit_actions(&idx, &q)
                            .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                        let kind = args.opt("kind");
                        if let Some(k) = kind {
                            if !matches!(k, "action" | "hiddenAction" | "build") {
                                return Err(CliError::Usage(
                                    "--kind 必须是 action、hiddenAction 或 build".to_string(),
                                ));
                            }
                        }
                        let limit = match args.opt("limit") {
                            None => None,
                            Some(_) => Some(args.opt_usize("limit", 20)?),
                        };
                        let offset = args.opt_usize("offset", 0)?;
                        Ok(compact_unit_actions_json(
                            &res,
                            kind,
                            args.opt("search"),
                            limit,
                            offset,
                        ))
                    }
                }
                Some("diff") => {
                    let before_p = args
                        .opt("before")
                        .ok_or_else(|| CliError::Usage("project diff 必须提供 --before".to_string()))?;
                    let after_p = args.opt("after").map(PathBuf::from).unwrap_or(proj);
                    let before_idx = scan_project(Path::new(before_p), ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let after_idx = scan_project(&after_p, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let res = diff_project_indexes(&before_idx, &after_idx)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(serde_json::to_value(res).unwrap())
                }
                _ => Err(CliError::Usage(
                    "project 子命令支持 init、summary、scan、diagnose、effective、impact、refs、assets、asset-visual、unit-actions、diff"
                        .to_string(),
                )),
            }
        }
        "change" => {
            let proj = project_path(args);
            match sub {
                Some("plan") => {
                    let ops_file = args
                        .opt("operations")
                        .ok_or_else(|| CliError::Usage("change plan 必须提供 --operations".to_string()))?;
                    let intent = args
                        .opt("intent")
                        .ok_or_else(|| CliError::Usage("change plan 必须提供 --intent".to_string()))?;
                    let raw = std::fs::read_to_string(ops_file)
                        .map_err(|e| CliError::Runtime("RWMOD_IO_ERROR".to_string(), e.to_string()))?;
                    let parsed: Value = serde_json::from_str(&raw)
                        .map_err(|e| CliError::Usage(format!("operations JSON 无效：{e}")))?;
                    let ops_val = if parsed.is_array() {
                        parsed
                    } else if let Some(arr) = parsed.get("operations") {
                        arr.clone()
                    } else {
                        return Err(CliError::Usage(
                            "operations 必须是数组或含 operations 字段的对象".to_string(),
                        ));
                    };
                    let ops: Vec<ChangeOperation> = serde_json::from_value(ops_val)
                        .map_err(|e| CliError::Usage(format!("操作定义无效：{e}")))?;
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let mut metadata = BTreeMap::new();
                    if let Some(ea) = args.options.get("explicit-action") {
                        let list: Vec<String> = ea.iter()
                            .flat_map(|value| value.split(','))
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect();
                        if !list.is_empty() {
                            metadata.insert("explicitActions".to_string(), json!(list));
                        }
                    }
                    let save = !args.flags.contains("preview-only");
                    let output = if save {
                        args.opt("output")
                            .map(|path| resolve_change_plan_output(&idx.root, Path::new(path)))
                            .transpose()
                            .map_err(|e| CliError::Usage(e.to_string()))?
                    } else {
                        None
                    };
                    let plan = prepare_change_plan(&idx, intent, ops, metadata)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let saved_output = if save {
                        let path = output.unwrap_or_else(|| {
                            idx.root
                                .join(".rwmod/plans")
                                .join(format!("{}.plan.json", plan.plan_hash))
                        });
                        save_change_plan(&idx.root, &path, &plan)
                            .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                        Some(path.to_string_lossy().into_owned())
                    } else {
                        None
                    };
                    if args.flags.contains("full-plan") {
                        Ok(json!({
                            "planId": plan.plan_id,
                            "planHash": plan.plan_hash,
                            "baseProjectHash": plan.base_project_hash,
                            "output": saved_output,
                            "plan": plan,
                        }))
                    } else {
                        Ok(compact_plan_summary_json(&plan, saved_output, !save))
                    }
                }
                Some("apply") => {
                    let plan_file = args
                        .opt("plan")
                        .ok_or_else(|| CliError::Usage("change apply 必须提供 --plan".to_string()))?;
                    let raw = std::fs::read_to_string(plan_file)
                        .map_err(|e| CliError::Runtime("RWMOD_IO_ERROR".to_string(), e.to_string()))?;
                    let plan: ChangePlan = serde_json::from_str(&raw)
                        .map_err(|e| CliError::Usage(format!("plan JSON 无效：{e}")))?;
                    let res = apply_change_plan(&proj, &plan, args.opt("authorize-write"))
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    if !res.applied {
                        return Err(CliError::ChangeApply(res));
                    }
                    Ok(serde_json::to_value(res).unwrap())
                }
                Some("inspect") => {
                    let plan_file = args
                        .opt("plan")
                        .ok_or_else(|| CliError::Usage("change inspect 必须提供 --plan".to_string()))?;
                    let raw = std::fs::read_to_string(plan_file)
                        .map_err(|e| CliError::Runtime("RWMOD_IO_ERROR".to_string(), e.to_string()))?;
                    let plan: ChangePlan = serde_json::from_str(&raw)
                        .map_err(|e| CliError::Usage(format!("plan JSON 无效：{e}")))?;
                    let idx = scan_project(&proj, ScanOptions::default())
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    inspect_change_plan(&idx, &plan, args.opt("path"), args.opt("section"))
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))
                }
                _ => Err(CliError::Usage("change 子命令支持 plan、inspect、apply".to_string())),
            }
        }
        "history" => {
            let proj = project_path(args);
            match sub {
                Some("list") => {
                    let items = list_history(&proj)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(json!({ "count": items.len(), "items": items }))
                }
                Some("restore") => {
                    let tx_id = args
                        .opt("transaction-id")
                        .ok_or_else(|| CliError::Usage("history restore 必须提供 --transaction-id".to_string()))?;
                    let manifest = restore_history(&proj, tx_id)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(serde_json::to_value(manifest).unwrap())
                }
                _ => Err(CliError::Usage("history 子命令支持 list、restore".to_string())),
            }
        }
        "pack" => {
            let proj = project_path(args);
            let res = pack_project(&proj, args.opt("output"))
                .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
            Ok(serde_json::to_value(res).unwrap())
        }
        "sim" => {
            let local_cfg_path = args
                .opt("local-config")
                .map(PathBuf::from)
                .unwrap_or_else(default_simulator_local_config_path);
            match sub {
                Some("link") => {
                    let dir = args
                        .positionals
                        .first()
                        .ok_or_else(|| CliError::Usage("sim link 必须提供仿真器目录".to_string()))?;
                    let cfg = link_simulator_home(Path::new(dir), &local_cfg_path)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(json!({
                        "configPath": local_cfg_path.to_string_lossy(),
                        "simulatorHome": cfg.simulator_home,
                    }))
                }
                Some("source-link") => {
                    let dir = args
                        .positionals
                        .first()
                        .ok_or_else(|| CliError::Usage("sim source-link 必须提供模组目录".to_string()))?;
                    link_simulator_source(Path::new(dir), args.opt("dependency-id"), &local_cfg_path)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))
                }
                Some("status") => {
                    let cfg = load_simulator_local_config(&local_cfg_path)
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    let exists = cfg
                        .simulator_home
                        .as_deref()
                        .is_some_and(|p| Path::new(p).exists());
                    Ok(json!({
                        "configPath": local_cfg_path.to_string_lossy(),
                        "simulatorHome": cfg.simulator_home,
                        "simulatorHomeExists": exists,
                        "sourceCount": cfg.sources.len(),
                    }))
                }
                Some("list") => {
                    let sessions = list_simulator_sessions(&project_path(args))
                        .map_err(|e| CliError::Runtime(e.code().to_string(), e.to_string()))?;
                    Ok(json!({ "count": sessions.len(), "sessions": sessions }))
                }
                _ => Err(CliError::Usage(
                    "sim 子命令当前在原生 CLI 支持 link、source-link、status、list".to_string(),
                )),
            }
        }
        other => Err(CliError::Usage(format!("未知命令：{other}"))),
    }
}

mod host;

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if let Some(status)=host::dispatch(&raw) {return status;}
    let json_mode = raw.iter().any(|a| a == "--json");
    let help_mode = raw.iter().any(|a| a == "--help" || a == "-h");
    let groups = ["kb", "project", "change", "history", "sim", "mcp"];

    let filtered: Vec<String> = raw
        .iter()
        .filter(|a| a.as_str() != "--json" && a.as_str() != "--help" && a.as_str() != "-h")
        .cloned()
        .collect();

    if help_mode || filtered.is_empty() {
        let topic = if filtered.is_empty() {
            None
        } else if groups.contains(&filtered[0].as_str()) && filtered.len() >= 2 {
            Some(format!("{} {}", filtered[0], filtered[1]))
        } else {
            Some(filtered[0].clone())
        };
        let label = match &topic {
            Some(t) => format!("help {t}"),
            None => "help".to_string(),
        };
        let args = ParsedArgs::parse(&[]);
        match dispatch("help", topic.as_deref(), &args) {
            Ok(data) => {
                let env = json!({
                    "schemaVersion": SCHEMA_VERSION,
                    "command": label,
                    "ok": true,
                    "data": data,
                });
                if json_mode {
                    println!("{}", canonical_json(&env));
                } else {
                    println!("{}", serde_json::to_string_pretty(&env).unwrap());
                }
                return ExitCode::SUCCESS;
            }
            Err(CliError::Usage(msg)) => {
                let env = json!({
                    "schemaVersion": SCHEMA_VERSION,
                    "command": label,
                    "ok": false,
                    "error": { "code": "RWMOD_CLI_USAGE", "message": msg }
                });
                if json_mode {
                    println!("{}", canonical_json(&env));
                } else {
                    eprintln!("错误 [RWMOD_CLI_USAGE]：{msg}");
                }
                return ExitCode::from(2);
            }
            Err(CliError::ChangeApply(_)) => unreachable!("帮助命令不会写入变更"),
            Err(CliError::Runtime(code, msg)) => {
                eprintln!("错误 [{code}]：{msg}");
                return ExitCode::from(1);
            }
        }
    }

    let command = filtered[0].clone();
    let (sub, rest) = if groups.contains(&command.as_str()) {
        let s = filtered.get(1).cloned();
        let r = if filtered.len() > 2 {
            &filtered[2..]
        } else {
            &[]
        };
        (s, r)
    } else {
        (None, &filtered[1..])
    };
    let parsed = ParsedArgs::parse(rest);
    let label = match &sub {
        Some(s) => format!("{command} {s}"),
        None => command.clone(),
    };

    if command == "mcp" {
        if sub.as_deref() != Some("stdio") {
            eprintln!("错误 [RWMOD_CLI_USAGE]：mcp 仅支持 stdio 子命令");
            return ExitCode::from(2);
        }
        if let Err(CliError::Usage(message)) = check_args(&command, sub.as_deref(), &parsed) {
            eprintln!("错误 [RWMOD_CLI_USAGE]：{message}");
            return ExitCode::from(2);
        }
        let cfg = parsed
            .opt("config")
            .map(PathBuf::from)
            .or_else(|| std::env::var("RWMOD_MCP_CONFIG").ok().map(PathBuf::from));
        if let Some(path) = cfg.as_ref().filter(|path| !path.is_file()) {
            eprintln!("错误 [RWMOD_MCP_ERROR]：MCP 配置文件不存在或无法打开：{}", path.display());
            return ExitCode::FAILURE;
        }
        let cfg = cfg.unwrap_or_else(|| PathBuf::from("rwmod.mcp.json"));
        match McpServer::from_config_path(&cfg).and_then(|s| s.serve_stdio()) {
            Ok(()) => return ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("错误 [RWMOD_MCP_ERROR]：{e}");
                return ExitCode::from(1);
            }
        }
    }

    match dispatch(&command, sub.as_deref(), &parsed) {
        Ok(data) => {
            let env = json!({
                "schemaVersion": SCHEMA_VERSION,
                "command": label,
                "ok": true,
                "data": data,
            });
            if json_mode {
                println!("{}", canonical_json(&env));
            } else {
                println!("{}", serde_json::to_string_pretty(&env["data"]).unwrap());
            }
            ExitCode::SUCCESS
        }
        Err(CliError::Usage(msg)) => {
            let env = json!({
                "schemaVersion": SCHEMA_VERSION,
                "command": label,
                "ok": false,
                "error": { "code": "RWMOD_CLI_USAGE", "message": msg }
            });
            if json_mode {
                println!("{}", canonical_json(&env));
            } else {
                eprintln!("错误 [RWMOD_CLI_USAGE]：{msg}");
            }
            ExitCode::from(2)
        }
        Err(CliError::ChangeApply(result)) => {
            let code = "RWMOD_CHANGE_APPLY_FAILED";
            let message = result.failure.as_deref().unwrap_or("变更计划应用失败");
            if json_mode {
                println!(
                    "{}",
                    canonical_json(&json!({
                        "schemaVersion": SCHEMA_VERSION,
                        "command": label,
                        "ok": false,
                        "error": { "code": code, "message": message, "details": result }
                    }))
                );
            } else {
                eprintln!("错误 [{code}]：{message}");
            }
            ExitCode::from(1)
        }
        Err(CliError::Runtime(code, msg)) => {
            let env = json!({
                "schemaVersion": SCHEMA_VERSION,
                "command": label,
                "ok": false,
                "error": { "code": code, "message": msg }
            });
            if json_mode {
                println!("{}", canonical_json(&env));
            } else {
                eprintln!("错误 [{code}]：{msg}");
            }
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_unsupported_or_incomplete_options_before_io() {
        for (command, sub, raw) in [
            ("change", Some("apply"), "--plan missing.json --dry-run"),
            ("change", Some("apply"), "--plan missing.json --project="),
            ("change", Some("plan"), "--preview-only=false"),
            ("history", Some("restore"), "--transaction-id x --project"),
            ("project", Some("init"), "--project a --project b"),
            ("search", None, "maxHp --personal"),
            ("pack", None, "--output"),
        ] {
            let args = ParsedArgs::parse(&raw.split_whitespace().map(str::to_owned).collect::<Vec<_>>());
            assert!(matches!(check_args(command, sub, &args), Err(CliError::Usage(_))), "{raw}");
        }
        let mut timing = ParsedArgs::parse(&["--path".into(), "a.ini".into(), "--path".into(), "b.ini".into()]);
        assert!(check_args("project", Some("unit-actions"), &timing).is_err());
        timing.flags.insert("timing".into());
        assert!(check_args("project", Some("unit-actions"), &timing).is_ok());
        let actions = ParsedArgs::parse(&["--explicit-action".into(), "globalTemplate".into(), "--explicit-action".into(), "bulkRename".into()]);
        assert!(check_args("change", Some("plan"), &actions).is_ok());
        let args = ParsedArgs::parse(&["--config".into()]);
        assert!(check_args("mcp", Some("stdio"), &args).is_err());
        let args = ParsedArgs::parse(&["--full-plan".into(), "--preview-only".into()]);
        assert!(check_args("change", Some("plan"), &args).is_ok());
    }
}
