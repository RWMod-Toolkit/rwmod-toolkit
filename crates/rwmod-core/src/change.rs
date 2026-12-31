//! 受控变更计划（ChangePlan）生成、预检门禁、事务式应用、历史快照与回滚恢复。

use crate::config::{load_project_config, LoadProjectConfigOptions, PROJECT_CONFIG_FILENAME};
use crate::effective::{resolve_effective, EffectiveIndex, EffectiveLookups};
use crate::error::CoreError;
use crate::pack::PathRules;
use crate::paths::{
    canonicalize_clean, normalize_mutable_project_path, normalize_relative_path, path_key,
    resolve_writable_inside_root,
};
use crate::project_write::{atomic_write, atomic_write_with_temp, ProjectWriteLock};
use crate::scan::{has_excluded_parent, scan_project, scan_project_with_overlay};
use crate::types::{ProjectIndex, ProjectReference, ProjectSymbol, ScanOptions};
use chrono::Utc;
use regex::Regex;
use rwmod_kb::{resolve_official_knowledge_paths, KnowledgeStore};
use rwmod_parser::{
    apply_text_edits, find_properties, parse_rwmod, remove_empty_section_edit,
    remove_property_edit, remove_section_edits, render_document, set_property_edit, ByteSpan,
    CstNode, PropertySelector, RwmodDocument, TextEdit,
};
use rwmod_schema::{
    canonical_json, cmp_en, make_stable_id, sha256_bytes, sha256_str, ChangeOperation, ChangePlan,
    Diagnostic, DiagnosticSeverity, GameVersion, ProjectConfig, SCHEMA_VERSION,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[cfg(test)]
mod tests;

const HISTORY_DIR: &str = ".rwmod/history";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub path: String,
    pub existed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_after_content_hash",
        skip_serializing_if = "Option::is_none"
    )]
    pub after_content_hash: Option<Option<String>>,
}

fn deserialize_after_content_hash<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryManifest {
    pub schema_version: String,
    pub transaction_id: String,
    pub project_id: String,
    pub kind: String,
    pub created_at: String,
    pub project_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_project_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_transaction_id: Option<String>,
    pub intent: String,
    pub entries: Vec<HistoryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyChangeResult {
    pub applied: bool,
    pub rolled_back: bool,
    pub transaction_id: String,
    pub changed_paths: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
    pub regressions: Vec<Diagnostic>,
    pub project_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
}

pub fn compute_change_plan_hash(plan: &ChangePlan) -> Result<String, CoreError> {
    let payload = json!({
        "schemaVersion": plan.schema_version,
        "planId": plan.plan_id,
        "projectId": plan.project_id,
        "baseProjectHash": plan.base_project_hash,
        "createdAt": plan.created_at,
        "intent": plan.intent,
        "operations": plan.operations,
        "baselineDiagnostics": plan.baseline_diagnostics,
        "metadata": plan.metadata,
    });
    Ok(sha256_str(&canonical_json(&payload)))
}

fn check_forbidden_knowledge_writes(operations: &[ChangeOperation]) -> Result<(), CoreError> {
    let mut touched_keys: Vec<String> = Vec::new();
    for op in operations {
        match op {
            ChangeOperation::SetProperty { key, .. } => touched_keys.push(key.clone()),
            ChangeOperation::CreateSection { input, .. } => {
                touched_keys.extend(input.properties.iter().flatten().map(|p| p.key.trim().to_owned()));
            }
            ChangeOperation::CreateUnit { properties, .. } => {
                for full in properties.keys() {
                    let k = full.split_once('.').map(|(_, k)| k).unwrap_or(full);
                    touched_keys.push(k.to_string());
                }
            }
            _ => {}
        }
    }
    if touched_keys.is_empty() {
        return Ok(());
    }
    let Ok(paths) = resolve_official_knowledge_paths(None, None) else {
        return Ok(());
    };
    if !paths.database_path.is_file() {
        return Ok(());
    }
    let store = KnowledgeStore::open(&paths.database_path)?;
    let facts = store.find_facts_by_identifiers(&touched_keys)?;
    for fact in facts {
        if fact
            .constraints
            .iter()
            .any(|c| c.contains("writePolicy=forbidden") || c.contains("禁止写入"))
        {
            return Err(CoreError::Message(format!(
                "知识库禁止写入属性：{}（{}）",
                fact.original_identifier, fact.spec_id
            )));
        }
    }
    Ok(())
}

const CHANGE_ENTITY_PREFIXES: &[(&str, &str)] = &[
    ("hiddenAction_", "action"),
    ("projectile_", "projectile"),
    ("animation_", "animation"),
    ("turret_", "turret"),
    ("action_", "action"),
    ("effect_", "effect"),
    ("leg_", "leg"),
    ("arm_", "arm"),
    ("attachment_", "attachment"),
];

fn explicit_actions(metadata: &BTreeMap<String, Value>) -> HashSet<String> {
    metadata
        .get("explicitActions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn require_explicit(
    explicit: &HashSet<String>,
    action: &str,
    label: &str,
) -> Result<(), CoreError> {
    if !explicit.contains(action) {
        return Err(CoreError::Message(format!(
            "{label} 需要计划 metadata.explicitActions 显式包含 {action}"
        )));
    }
    Ok(())
}

fn config_extensions(cfg: &ProjectConfig) -> HashSet<String> {
    cfg.config_extensions
        .iter()
        .chain(cfg.custom_extensions.iter())
        .map(|e| e.to_ascii_lowercase())
        .collect()
}

fn ext_lower(path: &str) -> String {
    Path::new(path)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_default()
}

fn is_all_units_template(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case("all-units.template"))
}

fn posix_dirname(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some((d, _)) if !d.is_empty() => d,
        _ => ".",
    }
}

fn posix_relative(from_dir: &str, to_path: &str) -> String {
    let from_parts: Vec<&str> = if from_dir == "." || from_dir.is_empty() {
        Vec::new()
    } else {
        from_dir.split('/').filter(|s| !s.is_empty() && *s != ".").collect()
    };
    let to_parts: Vec<&str> = to_path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    let mut common = 0usize;
    while common < from_parts.len()
        && common < to_parts.len()
        && from_parts[common].eq_ignore_ascii_case(to_parts[common])
    {
        common += 1;
    }
    let mut out = Vec::new();
    for _ in common..from_parts.len() {
        out.push("..");
    }
    for &p in &to_parts[common..] {
        out.push(p);
    }
    if out.is_empty() {
        ".".to_string()
    } else {
        out.join("/")
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn replace_identifier_ci(text: &str, old_name: &str, new_name: &str) -> String {
    if old_name.is_empty() {
        return text.to_string();
    }
    let lower_text = text.to_lowercase();
    let lower_old = old_name.to_lowercase();
    if lower_text.len() != text.len() {
        // Unicode 大小写映射长度变化时回退正则
        let pat = format!(r"(?i)(?:^|[^A-Za-z0-9_.-])({})(?:$|[^A-Za-z0-9_.-])", regex::escape(old_name));
        if let Ok(re) = Regex::new(&pat) {
            let mut out = String::with_capacity(text.len());
            let mut last = 0usize;
            for cap in re.captures_iter(text) {
                let m = cap.get(1).unwrap();
                out.push_str(&text[last..m.start()]);
                out.push_str(new_name);
                last = m.end();
            }
            out.push_str(&text[last..]);
            return out;
        }
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut pos = 0usize;
    while let Some(rel) = lower_text[pos..].find(&lower_old) {
        let start = pos + rel;
        let end = start + lower_old.len();
        let left_ok = start == 0 || !is_ident_char(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_ident_char(bytes[end]);
        if left_ok && right_ok {
            out.push_str(&text[pos..start]);
            out.push_str(new_name);
            pos = end;
        } else {
            out.push_str(&text[pos..start + 1]);
            pos = start + 1;
        }
    }
    out.push_str(&text[pos..]);
    out
}

fn replace_entity_reference(value: &str, entity: &str, old_name: &str, new_name: &str) -> String {
    let mut updated = replace_identifier_ci(value, old_name, new_name);
    for &(prefix, kind) in CHANGE_ENTITY_PREFIXES {
        if kind != entity {
            continue;
        }
        let prefixed_old = format!("{prefix}{old_name}");
        let prefixed_new = format!("{prefix}{new_name}");
        updated = replace_identifier_ci(&updated, &prefixed_old, &prefixed_new);
    }
    updated
}

fn replace_path_reference(value: &str, source_path: &str, from: &str, to: &str) -> String {
    let src_dir = posix_dirname(source_path);
    let old_rel = posix_relative(src_dir, from);
    let new_rel = posix_relative(src_dir, to);
    let mut candidates = vec![
        (format!("ROOT:{from}"), format!("ROOT:{to}")),
        (format!("/{from}"), format!("/{to}")),
        (from.to_string(), to.to_string()),
        (old_rel.clone(), new_rel.clone()),
        (old_rel.replace('/', "\\"), new_rel.replace('/', "\\")),
    ];
    candidates.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    let mut seen = HashSet::new();
    for (old_p, new_p) in candidates {
        if old_p.is_empty() || !seen.insert(old_p.to_lowercase()) {
            continue;
        }
        if let Ok(re) = Regex::new(&format!("(?i){}", regex::escape(&old_p))) {
            if re.is_match(value) {
                return re.replace_all(value, new_p.as_str()).into_owned();
            }
        }
    }
    value.to_string()
}

fn relocate_config_reference(
    value: &str,
    old_source: &str,
    new_source: &str,
    target_path: &str,
) -> String {
    let old_rel = posix_relative(posix_dirname(old_source), target_path);
    let new_rel = posix_relative(posix_dirname(new_source), target_path);
    let candidates = [
        (format!("ROOT:{target_path}"), format!("ROOT:{target_path}")),
        (format!("/{target_path}"), format!("/{target_path}")),
        (target_path.to_string(), target_path.to_string()),
        (old_rel.clone(), new_rel.clone()),
        (old_rel.replace('/', "\\"), new_rel.replace('/', "\\")),
    ];
    for (old_v, new_v) in candidates {
        if old_v.is_empty() || old_v == new_v {
            continue;
        }
        let replaced = replace_identifier_ci(value, &old_v, &new_v);
        if replaced != value {
            return replaced;
        }
    }
    value.to_string()
}

fn section_entity(section: &str) -> Option<(&'static str, &str, &str)> {
    let lower = section.to_lowercase();
    for &(prefix, kind) in CHANGE_ENTITY_PREFIXES {
        if lower.starts_with(&prefix.to_lowercase()) && section.len() > prefix.len() {
            return Some((kind, &section[prefix.len()..], &section[..prefix.len()]));
        }
    }
    None
}

/// 以模板原文为底稿。重复键只改最后一次声明，与单位载入时取值一致。
pub fn create_unit_source(
    template: &[u8],
    name: &str,
    properties: &BTreeMap<String, String>,
) -> Result<Vec<u8>, CoreError> {
    if name.trim().is_empty() || name.contains(['\0', '\r', '\n']) || name.contains("\"\"\"") {
        return Err(CoreError::Message("单位名称必须是非空单行文本".into()));
    }
    let mut bytes = template.to_vec();
    let mut fields: Vec<_> = properties.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    fields.sort_by(|a, b| cmp_en(a.0, b.0));
    for (field, value) in std::iter::once(("name", name)).chain(fields) {
        let (section, key) = field.split_once('.').unwrap_or(("core", field));
        if section.trim() != section || key.trim() != key {
            return Err(CoreError::Message(format!("属性名首尾不能有空格：{field}")));
        }
        if section == "core" && key == "name" && value != name {
            return Err(CoreError::Message("新单位的 name 与 unitName 不一致".into()));
        }
        let doc = parse_rwmod(&bytes);
        let mut selector = PropertySelector::new(section, key);
        selector.case_sensitive = true;
        selector.occurrence = Some(find_properties(&doc, &selector).len().max(1));
        let edit = set_property_edit(&doc, &selector, value)?;
        bytes = render_document(&doc, &[edit])?;
    }
    Ok(bytes)
}

pub fn create_section_edit(
    doc: &RwmodDocument,
    input: &rwmod_schema::SectionInput,
) -> Result<Option<TextEdit>, CoreError> {
    let section = input.section.trim();
    let before = input.before.as_deref().map(str::trim);
    let invalid = |s: &str| s.is_empty() || s.contains(['\0', '\r', '\n', '[', ']']) || s.contains("\"\"\"");
    if invalid(section) || before.is_some_and(invalid) {
        return Err(CoreError::Message("无效的节名或锚点".into()));
    }
    if before.is_none() && input.section_occurrence.is_some() {
        return Err(CoreError::Message("节锚点序号需要 before".into()));
    }
    let props = input.properties.as_deref().unwrap_or_default();
    if input.properties.is_some()
        && (props.is_empty()
            || props.iter().any(|p| {
                let key = p.key.trim();
                invalid(key)
                    || key.starts_with(['#', ';', '"'])
                    || key.contains([':', '='])
                    || p.value.contains(['\0', '\r', '\n'])
                    || p.value.contains("\"\"\"")
            }))
    {
        return Err(CoreError::Message("新节的属性键或单行值无效".into()));
    }
    let choose =
        |name: &str, occurrence: Option<usize>, label: &str| -> Result<Option<usize>, CoreError> {
            let indices = rwmod_parser::matching_sections(doc, name);
            if indices.is_empty() {
                return Ok(None);
            }
            let n = occurrence.unwrap_or(1);
            if n == 0 || n > indices.len() || (occurrence.is_none() && indices.len() > 1) {
                let lines = indices
                    .iter()
                    .enumerate()
                    .map(|(i, &idx)| format!("{}→行{}", i + 1, doc.nodes[idx].base().line))
                    .collect::<Vec<_>>()
                    .join("、");
                let reason = if occurrence.is_none() {
                    "出现多次，请指定序号".into()
                } else {
                    format!("未找到第 {n} 项")
                };
                return Err(CoreError::Message(format!(
                    "{label} [{name}] {reason}，候选 {lines}"
                )));
            }
            Ok(Some(indices[n - 1]))
        };
    let anchor = if let Some(name) = before {
        Some(
            choose(name, input.section_occurrence, "节锚点")?.ok_or_else(|| {
                let candidates = doc
                    .nodes
                    .iter()
                    .filter_map(|n| match n {
                        CstNode::Section { name, base, .. } => {
                            Some(format!("[{name}] 行{}", base.line))
                        }
                        _ => None,
                    })
                    .take(8)
                    .collect::<Vec<_>>()
                    .join("、");
                CoreError::Message(format!(
                    "节锚点 [{name}] 未找到，候选 {}",
                    if candidates.is_empty() {
                        "无"
                    } else {
                        &candidates
                    }
                ))
            })?,
        )
    } else {
        None
    };
    if let Some(idx) = choose(section, None, "目标节")? {
        let mut body = doc.nodes[idx + 1..]
            .iter()
            .take_while(|n| !matches!(n, CstNode::Section { .. }))
            .filter(|n| !matches!(n, CstNode::Blank { .. } | CstNode::Comment { .. }));
        if input.properties.is_some() && anchor.is_none_or(|end|idx<end) &&
            matches!(&doc.nodes[idx],CstNode::Section{name,..} if name==section) &&
            props.iter().all(|p|matches!(body.next(),Some(CstNode::Property{key,raw_value,..}) if key==p.key.trim() && raw_value.trim()==p.value.trim())) && body.next().is_none() {
            return Ok(None);
        }
        return Err(CoreError::Message(format!(
            "节已存在：[{section}] 行{}，内容或位置冲突",
            doc.nodes[idx].base().line
        )));
    }
    let mut pos = anchor.unwrap_or(doc.nodes.len());
    // 锚点前连续的注释仍归原节所有。
    while anchor.is_some() && pos > 0 && matches!(doc.nodes[pos - 1], CstNode::Comment { .. }) {
        pos -= 1;
    }
    let offset = doc
        .nodes
        .get(pos)
        .map_or(doc.source.len(), |n| n.base().range.start_byte);
    let eol = doc.predominant_line_ending.as_str();
    let mut text = String::new();
    if pos > 0 {
        let prev = &doc.nodes[pos - 1];
        if prev.base().range.start_byte < prev.base().range.end_byte {
            if prev.base().line_ending.as_str().is_empty() {
                text.push_str(eol);
            }
            if !matches!(prev, CstNode::Blank { .. }) {
                text.push_str(eol);
            }
        }
    }
    text.push_str(&format!("[{section}]{eol}"));
    for p in props {
        text.push_str(&format!("{}:{}{eol}", p.key.trim(), p.value));
    }
    if anchor.is_some() {
        text.push_str(eol);
    }
    Ok(Some(TextEdit::new(
        ByteSpan::new(offset, offset),
        text.into_bytes(),
    )))
}

fn node_content_text<'a>(doc: &'a RwmodDocument, node: &CstNode) -> &'a str {
    let r = node.base().content_range;
    std::str::from_utf8(&doc.source[r.start_byte..r.end_byte]).unwrap_or("")
}

fn node_range_and_eol(node: &CstNode) -> (ByteSpan, &str) {
    let b = node.base();
    (b.range, b.line_ending.as_str())
}

fn update_matching_references<F>(
    index: &ProjectIndex,
    base_configs: &HashMap<String, Vec<u8>>,
    overlay: &mut HashMap<String, Option<Vec<u8>>>,
    predicate: impl Fn(&ProjectReference) -> bool,
    mut update_fn: F,
) -> Result<usize, CoreError>
where
    F: FnMut(&str, &str, &[&ProjectReference]) -> String,
{
    let mut by_path: BTreeMap<String, Vec<(String, String, usize, Vec<&ProjectReference>)>> =
        BTreeMap::new();
    let mut group_idx: HashMap<String, (String, usize)> = HashMap::new();

    for r in index.references.iter().filter(|r| predicate(r)) {
        if r.indirect == Some(true) {
            continue;
        }
        let (Some(vr), Some(_)) = (r.value_range.or(r.range), r.property_key.as_deref()) else {
            continue;
        };
        let Some(file) = index.config_files.iter().find(|f| path_key(&f.path) == path_key(&r.path)) else {
            continue;
        };
        let mut target_prop: Option<(&str, &str, usize)> = None;
        for node in &file.document.nodes {
            if let CstNode::Property {
                base,
                section: Some(sec),
                key,
                value_range,
                ..
            } = node
            {
                if value_range.start_byte == vr.start_byte && value_range.end_byte == vr.end_byte {
                    let occ = file
                        .document
                        .nodes
                        .iter()
                        .filter(|n| match n {
                            CstNode::Property {
                                base: nb,
                                section: Some(s),
                                key: k,
                                ..
                            } => {
                                s.eq_ignore_ascii_case(sec)
                                    && k.eq_ignore_ascii_case(key)
                                    && nb.range.start_byte <= base.range.start_byte
                            }
                            _ => false,
                        })
                        .count();
                    target_prop = Some((sec.as_str(), key.as_str(), occ));
                    break;
                }
            }
        }
        let Some((sec, key, occ)) = target_prop else {
            continue;
        };
        let gkey = format!(
            "{}\0{}\0{}\0{occ}",
            path_key(&r.path),
            sec.to_lowercase(),
            key.to_lowercase()
        );
        if let Some((p, idx)) = group_idx.get(&gkey) {
            by_path.get_mut(p).unwrap()[*idx].3.push(r);
        } else {
            let list = by_path.entry(r.path.clone()).or_default();
            let idx = list.len();
            list.push((sec.to_string(), key.to_string(), occ, vec![r]));
            group_idx.insert(gkey, (r.path.clone(), idx));
        }
    }

    let mut changed = 0usize;
    for (path, descriptors) in by_path {
        let raw = if let Some(entry) = overlay.get(&path) {
            match entry {
                Some(b) => b.clone(),
                None => continue,
            }
        } else if let Some(b) = base_configs.get(&path) {
            b.clone()
        } else {
            continue;
        };
        let doc = parse_rwmod(&raw);
        let mut edits: Vec<TextEdit> = Vec::new();
        for (sec, key, occ, refs) in descriptors {
            let mut sel = PropertySelector::new(&sec, &key);
            sel.occurrence = Some(occ);
            let found = find_properties(&doc, &sel);
            let Some(prop) = found.get(occ.saturating_sub(1)) else {
                continue;
            };
            let CstNode::Property { value, .. } = prop else {
                continue;
            };
            let next_val = update_fn(value, &path, &refs);
            if next_val == *value {
                continue;
            }
            edits.push(set_property_edit(&doc, &sel, &next_val)?);
            changed += 1;
        }
        if !edits.is_empty() {
            overlay.insert(path, Some(render_document(&doc, &edits)?));
        }
    }
    Ok(changed)
}

/// 在内存 overlay 中演练全部操作，返回受影响路径及其目标字节（`None` 表示删除）。
pub fn simulate_operations(
    index: &ProjectIndex,
    operations: &[ChangeOperation],
) -> Result<HashMap<String, Option<Vec<u8>>>, CoreError> {
    simulate_operations_with_context(index, operations, &BTreeMap::new(), None)
}

pub fn simulate_operations_with_context(
    index: &ProjectIndex,
    operations: &[ChangeOperation],
    metadata: &BTreeMap<String, Value>,
    plan_id: Option<&str>,
) -> Result<HashMap<String, Option<Vec<u8>>>, CoreError> {
    if operations
        .iter()
        .any(|o| matches!(o, ChangeOperation::InlineDirectoryTemplate { .. }))
        && operations.len() != 1
    {
        return Err(CoreError::Message(
            "inlineDirectoryTemplate 必须作为计划中的唯一原子操作".to_string(),
        ));
    }

    let explicit = explicit_actions(metadata);
    let cfg_exts = config_extensions(&index.config);
    let asset_exts: HashSet<String> = index
        .config
        .asset_extensions
        .iter()
        .map(|e| e.to_ascii_lowercase())
        .collect();

    let mut overlay: HashMap<String, Option<Vec<u8>>> = HashMap::new();
    let packing = &index.config.packing;
    let rules = PathRules::compile(&packing.include, &packing.exclude)?;
    let base_configs: HashMap<String, Vec<u8>> = index
        .config_files
        .iter()
        .map(|f| (f.path.clone(), f.document.source.clone()))
        .collect();

    let read_current = |path: &str, ov: &HashMap<String, Option<Vec<u8>>>| -> Option<Vec<u8>> {
        if let Some(entry) = ov.get(path) {
            entry.clone()
        } else {
            base_configs.get(path).cloned()
        }
    };

    let current_project_cfg =
        |ov: &HashMap<String, Option<Vec<u8>>>| -> Result<ProjectConfig, CoreError> {
            if let Some(Some(bytes)) = ov.get("rwmod.config.json") {
                Ok(serde_json::from_slice(bytes)?)
            } else {
                Ok(index.config.clone())
            }
        };

    let all_config_paths = |ov: &HashMap<String, Option<Vec<u8>>>| -> Vec<String> {
        let mut set: HashSet<String> = index.config_files.iter().map(|f| f.path.clone()).collect();
        for (p, content) in ov {
            if content.is_none() {
                set.remove(p);
            } else if cfg_exts.contains(&ext_lower(p)) {
                set.insert(p.clone());
            }
        }
        let mut v: Vec<String> = set.into_iter().collect();
        v.sort_by(|a, b| cmp_en(a, b));
        v
    };

    for op in operations {
        match op {
            ChangeOperation::SetProperty {
                path,
                section,
                key,
                value,
                section_occurrence,
                occurrence,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let mut sel = PropertySelector::new(section, key);
                sel.occurrence = Some(*occurrence);
                sel.section_occurrence = *section_occurrence;
                let edit = set_property_edit(&doc, &sel, value)?;
                let updated = render_document(&doc, &[edit])?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::RemoveProperty {
                path,
                section,
                key,
                section_occurrence,
                occurrence,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let mut sel = PropertySelector::new(section, key);
                sel.occurrence = Some(*occurrence);
                sel.section_occurrence = *section_occurrence;
                let edit = remove_property_edit(&doc, &sel)?;
                let updated = render_document(&doc, &[edit])?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::RemoveEmptySection { path, section } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let edit = remove_empty_section_edit(&doc, section)?;
                let updated = render_document(&doc, &[edit])?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::RemoveSection {
                path,
                section,
                section_occurrence,
                comments,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let edits =
                    remove_section_edits(&doc, section, *section_occurrence, comments == "keep")?;
                let updated = render_document(&doc, &edits)?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::CreateSection { path, input } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                if let Some(edit) = create_section_edit(&doc, input)? {
                    overlay.insert(norm, Some(render_document(&doc, &[edit])?));
                }
            }
            ChangeOperation::RenameSection {
                path,
                section,
                new_section,
                section_occurrence,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let edits = rwmod_parser::rename_section_edits(
                    &doc, section, new_section, *section_occurrence,
                )?;
                overlay.insert(norm, Some(render_document(&doc, &edits)?));
            }
            ChangeOperation::WriteTemplate { path, content } => {
                let norm = normalize_mutable_project_path(path, false)?;
                if !norm.to_ascii_lowercase().ends_with(".template") {
                    return Err(CoreError::Message("模板路径必须以 .template 结尾".to_string()));
                }
                overlay.insert(norm, Some(content.as_bytes().to_vec()));
            }
            ChangeOperation::CreateUnit {
                path,
                unit_name,
                template_path,
                properties,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                if !cfg_exts.contains(&ext_lower(&norm))
                    || !rules.is_included(&norm)
                    || has_excluded_parent(&norm)
                {
                    return Err(CoreError::Message(format!(
                        "新单位路径不在模组配置扫描范围内：{norm}"
                    )));
                }
                let key = path_key(&norm);
                if resolve_writable_inside_root(&index.root, &norm)?.try_exists()?
                    || base_configs
                        .keys()
                        .chain(overlay.keys())
                        .any(|p| path_key(p) == key)
                {
                    return Err(CoreError::Message(format!("新单位目标已存在：{norm}")));
                }
                let template = if let Some(path) = template_path {
                    let path = normalize_mutable_project_path(path, false)?;
                    if !cfg_exts.contains(&ext_lower(&path)) {
                        return Err(CoreError::Message(format!("模板必须是项目配置文件：{path}")));
                    }
                    read_current(&path, &overlay)
                        .ok_or_else(|| CoreError::NotFound(format!("模板不存在：{path}")))?
                } else {
                    Vec::new()
                };
                let source = create_unit_source(&template, unit_name, properties)?;
                overlay.insert(norm, Some(source));
            }
            ChangeOperation::DeleteConfigFile {
                path,
                expected_hash,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("待删除文件不存在：{norm}")))?;
                let actual = sha256_bytes(&raw);
                if actual != *expected_hash {
                    return Err(CoreError::Message(format!(
                        "删除文件哈希不匹配：{norm}（期望 {expected_hash}，实际 {actual}）"
                    )));
                }
                if is_all_units_template(&norm) {
                    require_explicit(&explicit, "globalTemplate", "删除目录全局模板")?;
                }
                overlay.insert(norm, None);
            }
            ChangeOperation::ReplaceConfigFile {
                path,
                expected_hash,
                content,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                if !cfg_exts.contains(&ext_lower(&norm))
                    || !rules.is_included(&norm)
                    || has_excluded_parent(&norm)
                {
                    return Err(CoreError::Message(format!(
                        "候选路径不在模组配置扫描范围内：{norm}"
                    )));
                }
                if index
                    .config_files
                    .iter()
                    .any(|file| path_key(&file.path) == path_key(&norm) && file.path != norm)
                {
                    return Err(CoreError::Message(format!(
                        "候选路径大小写与现有源码不同：{norm}"
                    )));
                }
                let target = resolve_writable_inside_root(&index.root, &norm)?;
                let before_hash = read_optional_file(&target)?.as_deref().map(sha256_bytes);
                let staged_hash = read_current(&norm, &overlay).as_deref().map(sha256_bytes);
                if before_hash != *expected_hash || staged_hash != *expected_hash {
                    return Err(CoreError::Message(format!("配置文件基线哈希不匹配：{norm}")));
                }
                if content.is_none() && is_all_units_template(&norm) {
                    require_explicit(&explicit, "globalTemplate", "删除目录全局模板")?;
                }
                overlay.insert(norm, content.as_ref().map(|s| s.as_bytes().to_vec()));
            }
            ChangeOperation::EnableWritePermission => {
                let mut cfg = current_project_cfg(&overlay)?;
                if cfg.permissions.write {
                    return Err(CoreError::Message("项目配置 permissions.write 已为 true".into()));
                }
                cfg.permissions.write = true;
                let text = format!("{}\n", serde_json::to_string_pretty(&cfg)?);
                overlay.insert("rwmod.config.json".to_string(), Some(text.into_bytes()));
            }
            ChangeOperation::AddPackingExclude { pattern } => {
                let mut cfg = current_project_cfg(&overlay)?;
                if cfg
                    .packing
                    .exclude
                    .iter()
                    .any(|p| p.eq_ignore_ascii_case(pattern))
                {
                    return Err(CoreError::Message(format!("打包排除模式已存在：{pattern}")));
                }
                cfg.packing.exclude.push(pattern.clone());
                let text = format!("{}\n", serde_json::to_string_pretty(&cfg)?);
                overlay.insert("rwmod.config.json".to_string(), Some(text.into_bytes()));
            }
            ChangeOperation::InlineDirectoryTemplate {
                path,
                expected_hash,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                if !is_all_units_template(&norm) {
                    return Err(CoreError::Message(
                        "inlineDirectoryTemplate 只接受 all-units.template".to_string(),
                    ));
                }
                require_explicit(&explicit, "globalTemplate", "回融目录全局模板")?;
                let pk = path_key(&norm);
                let file = index
                    .config_files
                    .iter()
                    .find(|f| path_key(&f.path) == pk)
                    .ok_or_else(|| CoreError::NotFound(format!("项目索引中不存在目录模板：{norm}")))?;
                if file.content_hash != *expected_hash {
                    return Err(CoreError::Message(format!("目录模板原始哈希不匹配：{norm}")));
                }
                let sym_ids: HashSet<&str> = index
                    .symbols
                    .iter()
                    .filter(|s| path_key(&s.path) == pk)
                    .map(|s| s.symbol_id.as_str())
                    .collect();
                let explicit_incoming = index
                    .references
                    .iter()
                    .filter(|r| {
                        r.effective != Some(false) && path_key(&r.path) != pk
                            && r.property_key.as_deref() != Some("@all-units.template")
                            && ((r.kind == "fileInherits" && path_key(&r.target) == pk)
                                || r.resolved_symbol_ids.iter().any(|id| sym_ids.contains(id.as_str())))
                    })
                    .count();
                if explicit_incoming > 0 {
                    return Err(CoreError::Message(format!(
                        "目录模板还有 {explicit_incoming} 条显式引用，拒绝回融：{norm}"
                    )));
                }
                let mut consumers: Vec<String> = index
                    .references
                    .iter()
                    .filter(|r| {
                        r.kind == "fileInherits"
                            && r.property_key.as_deref() == Some("@all-units.template")
                            && path_key(&r.target) == pk
                    })
                    .map(|r| r.path.clone())
                    .collect();
                consumers.sort_by(|a, b| cmp_en(a, b));
                consumers.dedup();
                if consumers.is_empty() {
                    return Err(CoreError::Message(format!("目录模板没有直接消费者：{norm}")));
                }

                let eff_with = EffectiveIndex {
                    config: &index.config,
                    config_files: &index.config_files,
                    references: &index.references,
                };
                let lookups_with = EffectiveLookups::build(&eff_with);
                let without_files: Vec<_> = index
                    .config_files
                    .iter()
                    .filter(|f| path_key(&f.path) != pk)
                    .cloned()
                    .collect();
                let without_refs: Vec<_> = index
                    .references
                    .iter()
                    .filter(|r| !(r.kind == "fileInherits" && path_key(&r.target) == pk))
                    .cloned()
                    .collect();
                let eff_without = EffectiveIndex {
                    config: &index.config,
                    config_files: &without_files,
                    references: &without_refs,
                };
                let lookups_without = EffectiveLookups::build(&eff_without);

                for consumer in &consumers {
                    let full = resolve_effective(&eff_with, &lookups_with, consumer, None)?;
                    let rem = resolve_effective(&eff_without, &lookups_without, consumer, None)?;
                    let rem_map: HashMap<(String, String), String> = rem
                        .properties
                        .into_iter()
                        .filter(|p| !p.key.eq_ignore_ascii_case("copyFrom") && !p.key.starts_with('@'))
                        .map(|p| ((p.section.to_lowercase(), p.key.to_lowercase()), p.value))
                        .collect();
                    for prop in full.properties {
                        if prop.key.eq_ignore_ascii_case("copyFrom") || prop.key.starts_with('@') {
                            continue;
                        }
                        let k = (prop.section.to_lowercase(), prop.key.to_lowercase());
                        if rem_map.get(&k).map(String::as_str) != Some(prop.value.as_str()) {
                            let raw = read_current(consumer, &overlay).ok_or_else(|| {
                                CoreError::NotFound(format!("消费者文件不存在：{consumer}"))
                            })?;
                            let doc = parse_rwmod(&raw);
                            let cnt = find_properties(
                                &doc,
                                &PropertySelector::new(&prop.section, &prop.key),
                            )
                            .len();
                            let mut sel = PropertySelector::new(&prop.section, &prop.key);
                            sel.occurrence = Some(cnt.max(1));
                            let edit = set_property_edit(&doc, &sel, &prop.value)?;
                            overlay.insert(consumer.clone(), Some(render_document(&doc, &[edit])?));
                        }
                    }
                }
                overlay.insert(norm, None);
            }
            ChangeOperation::AlignBuildingFootprint { path } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let eff_idx = EffectiveIndex {
                    config: &index.config,
                    config_files: &index.config_files,
                    references: &index.references,
                };
                let lookups = EffectiveLookups::build(&eff_idx);
                let eff = resolve_effective(&eff_idx, &lookups, &norm, Some("core"))?;
                let get_val = |k: &str| -> Option<String> {
                    if let Some(CstNode::Property { value, .. }) =
                        find_properties(&doc, &PropertySelector::new("core", k)).first()
                    {
                        return Some(value.clone());
                    }
                    eff.properties
                        .iter()
                        .find(|p| p.key.eq_ignore_ascii_case(k))
                        .map(|p| p.value.clone())
                };
                let fp = get_val("footprint").ok_or_else(|| {
                    CoreError::Message(format!("建筑 {norm} 的有效 footprint 必须是四个整数"))
                })?;
                let bounds: Vec<i64> = fp
                    .split(',')
                    .map(|s| s.trim().parse::<i64>())
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| {
                        CoreError::Message(format!("建筑 {norm} 的有效 footprint 必须是四个整数"))
                    })?;
                if bounds.len() != 4 {
                    return Err(CoreError::Message(format!(
                        "建筑 {norm} 的有效 footprint 必须是四个整数"
                    )));
                }
                if bounds[0] > bounds[2] || bounds[1] > bounds[3] {
                    return Err(CoreError::Message(format!(
                        "建筑 {norm} 的 footprint 边界顺序无效"
                    )));
                }
                let targets = [
                    ("buildingToFootprintOffsetX", (bounds[0] + bounds[2] + 1) * 10),
                    ("buildingToFootprintOffsetY", (bounds[1] + bounds[3] + 1) * 10),
                ];
                let mut changed = false;
                for (k, expected) in targets {
                    let actual: Option<i64> = match get_val(k) {
                        None => Some(10),
                        Some(v) => v.trim().parse::<i64>().ok(),
                    };
                    if actual == Some(expected) {
                        continue;
                    }
                    let cur = read_current(&norm, &overlay).unwrap();
                    let d = parse_rwmod(&cur);
                    let edit =
                        set_property_edit(&d, &PropertySelector::new("core", k), &expected.to_string())?;
                    overlay.insert(norm.clone(), Some(render_document(&d, &[edit])?));
                    changed = true;
                }
                if !changed {
                    return Err(CoreError::Message(format!(
                        "建筑 {norm} 的实体偏移已与 footprint 对齐"
                    )));
                }
            }
            ChangeOperation::RemoveInvalidLine {
                path,
                line,
                expected_text,
            } => {
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let has_issue = doc
                    .issues
                    .iter()
                    .any(|i| i.code == "RWPARSE003" && i.line == *line);
                let target_node = doc
                    .nodes
                    .iter()
                    .find(|n| matches!(n, CstNode::Raw { base, .. } if base.line == *line));
                let Some(node) = target_node.filter(|_| has_issue) else {
                    return Err(CoreError::Message(format!(
                        "第 {line} 行不存在 RWPARSE003，拒绝删除"
                    )));
                };
                if node_content_text(&doc, node) != expected_text {
                    return Err(CoreError::Message(format!(
                        "第 {line} 行内容与 expectedText 不一致，拒绝删除"
                    )));
                }
                let (range, _) = node_range_and_eol(node);
                let updated = apply_text_edits(&doc.source, &[TextEdit::new(range, Vec::new())])?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::InsertComment {
                path,
                before_text,
                comment,
                occurrence,
            } => {
                if *occurrence == 0 {
                    return Err(CoreError::Message("注释锚点序号必须从 1 开始".into()));
                }
                if [before_text, comment]
                    .iter()
                    .any(|s| s.is_empty() || s.contains(['\0', '\r', '\n']))
                {
                    return Err(CoreError::Message(
                        "注释和锚点必须是非空单行文本，不能含空字符".into(),
                    ));
                }
                let norm = normalize_mutable_project_path(path, false)?;
                let raw = read_current(&norm, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm}")))?;
                let doc = parse_rwmod(&raw);
                let Some(target) = doc
                    .nodes
                    .iter()
                    .filter(|n| node_content_text(&doc, n) == before_text)
                    .nth(*occurrence - 1)
                else {
                    return Err(CoreError::NotFound(format!(
                        "未找到文本 {before_text} 的第 {occurrence} 次出现"
                    )));
                };
                let (range, eol) = node_range_and_eol(target);
                let le = if eol.is_empty() {
                    doc.predominant_line_ending.as_str()
                } else {
                    eol
                };
                let text = format!("# {comment}{le}");
                let updated = apply_text_edits(
                    &doc.source,
                    &[TextEdit::new(
                        ByteSpan::new(range.start_byte, range.start_byte),
                        text.into_bytes(),
                    )],
                )?;
                overlay.insert(norm, Some(updated));
            }
            ChangeOperation::ExtractSections {
                path,
                target_path,
                owner_path,
                sections,
                header_comment,
            } => {
                let norm_src = normalize_mutable_project_path(path, false)?;
                let norm_dst = normalize_mutable_project_path(target_path, false)?;
                let norm_owner = match owner_path {
                    Some(o) => normalize_mutable_project_path(o, false)?,
                    None => norm_src.clone(),
                };
                if path_key(&norm_src) == path_key(&norm_dst) {
                    return Err(CoreError::Message("节提取的源文件与目标文件不能相同".to_string()));
                }
                if !cfg_exts.contains(&ext_lower(&norm_dst)) {
                    return Err(CoreError::Message(format!(
                        "节提取目标扩展名未列入 configExtensions/customExtensions：{norm_dst}"
                    )));
                }
                let dst_abs = resolve_writable_inside_root(&index.root, &norm_dst)?;
                if overlay.contains_key(&norm_dst) || dst_abs.exists() {
                    return Err(CoreError::Message(format!("节提取目标已存在：{norm_dst}")));
                }
                let req_lower: Vec<String> = sections.iter().map(|s| s.to_lowercase()).collect();
                if req_lower.iter().collect::<HashSet<_>>().len() != req_lower.len() {
                    return Err(CoreError::Message("节提取列表不能包含重复名称".to_string()));
                }
                if req_lower.iter().any(|s| s == "core") {
                    return Err(CoreError::Message("节提取不允许移动 [core]".to_string()));
                }
                let raw = read_current(&norm_src, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm_src}")))?;
                let doc = parse_rwmod(&raw);
                let sec_nodes: Vec<(&str, ByteSpan)> = doc
                    .nodes
                    .iter()
                    .filter_map(|n| match n {
                        CstNode::Section { base, name, .. } => Some((name.as_str(), base.range)),
                        _ => None,
                    })
                    .collect();
                let mut ranges: Vec<ByteSpan> = Vec::with_capacity(sections.len());
                for name in sections {
                    let matched: Vec<usize> = sec_nodes
                        .iter()
                        .enumerate()
                        .filter(|(_, (n, _))| n.eq_ignore_ascii_case(name))
                        .map(|(i, _)| i)
                        .collect();
                    if matched.len() != 1 {
                        return Err(CoreError::Message(format!(
                            "节 [{name}] 应精确匹配一次，实际为 {} 次",
                            matched.len()
                        )));
                    }
                    let idx = matched[0];
                    let start = sec_nodes[idx].1.start_byte;
                    let end = sec_nodes
                        .get(idx + 1)
                        .map(|(_, r)| r.start_byte)
                        .unwrap_or(doc.source.len());
                    ranges.push(ByteSpan::new(start, end));
                }
                ranges.sort_by_key(|r| r.start_byte);

                let mut extracted = Vec::new();
                if let Some(hc) = header_comment {
                    extracted.extend_from_slice(
                        format!("# {hc}{}", doc.predominant_line_ending.as_str()).as_bytes(),
                    );
                }
                for r in &ranges {
                    extracted.extend_from_slice(&doc.source[r.start_byte..r.end_byte]);
                }
                overlay.insert(norm_dst.clone(), Some(extracted));
                let del_edits: Vec<TextEdit> = ranges
                    .iter()
                    .map(|&r| TextEdit::new(r, Vec::new()))
                    .collect();
                overlay.insert(norm_src, Some(apply_text_edits(&doc.source, &del_edits)?));

                let owner_raw = read_current(&norm_owner, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("配置文件不存在：{norm_owner}")))?;
                let owner_doc = parse_rwmod(&owner_raw);
                let rel_target = posix_relative(posix_dirname(&norm_owner), &norm_dst);
                let cf_props = find_properties(&owner_doc, &PropertySelector::new("core", "copyFrom"));
                if let Some(CstNode::Property { value, .. }) = cf_props.last() {
                    if value
                        .split(',')
                        .any(|e| e.trim().eq_ignore_ascii_case(&rel_target))
                    {
                        return Err(CoreError::Message(format!(
                            "copyFrom 已包含节提取目标：{rel_target}"
                        )));
                    }
                    let trimmed = value.trim();
                    let next = if trimmed.is_empty() || trimmed == "IGNORE" {
                        rel_target
                    } else if trimmed.ends_with(',') {
                        format!("{trimmed}{rel_target}")
                    } else {
                        format!("{trimmed},{rel_target}")
                    };
                    let mut sel = PropertySelector::new("core", "copyFrom");
                    sel.occurrence = Some(cf_props.len());
                    let edit = set_property_edit(&owner_doc, &sel, &next)?;
                    overlay.insert(norm_owner, Some(render_document(&owner_doc, &[edit])?));
                } else {
                    let edit = set_property_edit(
                        &owner_doc,
                        &PropertySelector::new("core", "copyFrom"),
                        &rel_target,
                    )?;
                    overlay.insert(norm_owner, Some(render_document(&owner_doc, &[edit])?));
                }
            }
            ChangeOperation::RenameEntity {
                entity,
                old_name,
                path,
                symbol_id,
                new_name,
                update_references,
            } => {
                require_explicit(&explicit, "bulkRename", "实体重命名")?;
                if old_name.eq_ignore_ascii_case(new_name) {
                    return Err(CoreError::Message("实体新旧名称不能相同".to_string()));
                }
                let scoped = path.is_some() || symbol_id.is_some();
                let selected: Vec<&ProjectSymbol> = index
                    .symbols
                    .iter()
                    .filter(|s| {
                        s.kind == *entity
                            && s.name.eq_ignore_ascii_case(old_name)
                            && path.as_deref().is_none_or(|p| path_key(&s.path) == path_key(p))
                            && symbol_id.as_deref().is_none_or(|id| s.symbol_id == id)
                    })
                    .collect();
                if scoped && selected.len() != 1 {
                    return Err(CoreError::Message(format!(
                        "实体重命名选择器命中 {} 个定义",
                        selected.len()
                    )));
                }
                let old_syms: HashSet<&str> = selected.iter().map(|s| s.symbol_id.as_str()).collect();
                if *update_references {
                    let matches = |r: &ProjectReference| -> bool {
                        r.target_kind.as_deref() == Some(entity.as_str())
                            && r.target.eq_ignore_ascii_case(old_name)
                            && r.effective != Some(false)
                            && ((!scoped && r.resolved_symbol_ids.is_empty())
                                || r.resolved_symbol_ids.iter().any(|id| old_syms.contains(id.as_str())))
                    };
                    if scoped {
                        let tok = |r: &ProjectReference| {
                            format!(
                                "{}:{}:{}",
                                r.path,
                                r.range.map(|x| x.start_byte).unwrap_or(0),
                                r.range.map(|x| x.end_byte).unwrap_or(0)
                            )
                        };
                        let sel_toks: HashSet<String> = index
                            .references
                            .iter()
                            .filter(|r| matches(r))
                            .map(tok)
                            .collect();
                        if let Some(shared) = index.references.iter().find(|r| {
                            sel_toks.contains(&tok(r))
                                && r.effective != Some(false)
                                && r.target_kind.as_deref() == Some(entity.as_str())
                                && r.resolved_symbol_ids.iter().any(|id| !old_syms.contains(id.as_str()))
                        }) {
                            return Err(CoreError::Message(format!(
                                "共享引用 {} 被多个单位使用；请先将目标单位的调用独立到自身配置",
                                shared.path
                            )));
                        }
                    }
                    let _ = update_matching_references(
                        index,
                        &base_configs,
                        &mut overlay,
                        matches,
                        |val, _, _| replace_entity_reference(val, entity, old_name, new_name),
                    )?;
                }

                // 重命名定义本身
                let def_filter = if scoped { Some(selected[0]) } else { None };
                let mut defs_changed = 0usize;
                for cfg_path in all_config_paths(&overlay) {
                    if let Some(d) = def_filter {
                        if path_key(&cfg_path) != path_key(&d.path) {
                            continue;
                        }
                    }
                    let Some(raw) = read_current(&cfg_path, &overlay) else { continue };
                    let doc = parse_rwmod(&raw);
                    let mut edits: Vec<TextEdit> = Vec::new();
                    if entity == "unit" {
                        for node in &doc.nodes {
                            if let CstNode::Property {
                                section: Some(sec),
                                key,
                                value,
                                value_range,
                                ..
                            } = node
                            {
                                if sec.eq_ignore_ascii_case("core")
                                    && key.eq_ignore_ascii_case("name")
                                    && value.eq_ignore_ascii_case(old_name)
                                {
                                    edits.push(TextEdit::new(
                                        *value_range,
                                        new_name.as_bytes().to_vec(),
                                    ));
                                    defs_changed += 1;
                                }
                            }
                        }
                    } else if entity == "memory" {
                        for node in &doc.nodes {
                            if let CstNode::Property {
                                key,
                                value,
                                value_range,
                                ..
                            } = node
                            {
                                if key.eq_ignore_ascii_case("defineUnitMemory") {
                                    let updated = replace_identifier_ci(value, old_name, new_name);
                                    if updated != *value {
                                        edits.push(TextEdit::new(
                                            *value_range,
                                            updated.into_bytes(),
                                        ));
                                        defs_changed += 1;
                                    }
                                }
                            }
                        }
                    } else {
                        for node in &doc.nodes {
                            if let CstNode::Section {
                                name, name_range, ..
                            } = node
                            {
                                if let Some((ekind, ename, prefix)) = section_entity(name) {
                                    if ekind == entity && ename.eq_ignore_ascii_case(old_name) {
                                        if let Some(d) = def_filter {
                                            if d.section.as_deref() != Some(name.as_str()) {
                                                continue;
                                            }
                                        }
                                        edits.push(TextEdit::new(
                                            *name_range,
                                            format!("{prefix}{new_name}").into_bytes(),
                                        ));
                                        defs_changed += 1;
                                    }
                                }
                            }
                        }
                    }
                    if !edits.is_empty() {
                        overlay.insert(cfg_path, Some(render_document(&doc, &edits)?));
                    }
                }
                if defs_changed == 0 {
                    return Err(CoreError::NotFound(format!(
                        "未找到要重命名的 {entity}：{old_name}"
                    )));
                }
            }
            ChangeOperation::UpdateReferences {
                reference_type,
                old_target,
                new_target,
                paths,
            } => {
                if paths.is_empty() {
                    require_explicit(&explicit, "bulkRename", "全项目引用更新")?;
                }
                let path_set: HashSet<String> = paths.iter().map(|p| path_key(p)).collect();
                let changed = update_matching_references(
                    index,
                    &base_configs,
                    &mut overlay,
                    |r| {
                        (path_set.is_empty() || path_set.contains(&path_key(&r.path)))
                            && (r.kind == *reference_type
                                || r.target_kind.as_deref() == Some(reference_type.as_str()))
                            && r.target.eq_ignore_ascii_case(old_target)
                    },
                    |val, _, _| replace_identifier_ci(val, old_target, new_target),
                )?;
                if changed == 0 {
                    return Err(CoreError::NotFound(format!(
                        "没有找到匹配的 {reference_type} 引用：{old_target}"
                    )));
                }
            }
            ChangeOperation::MoveAsset {
                from,
                to,
                update_references,
            } => {
                let nf = normalize_mutable_project_path(from, false)?;
                let nt = normalize_mutable_project_path(to, false)?;
                if path_key(&nf) == path_key(&nt) {
                    return Err(CoreError::Message(
                        "素材源路径与目标路径不能相同或仅大小写不同".to_string(),
                    ));
                }
                if !asset_exts.contains(&ext_lower(&nf)) || !asset_exts.contains(&ext_lower(&nt)) {
                    return Err(CoreError::Message(
                        "素材移动的源和目标扩展名都必须在 assetExtensions 白名单中".to_string(),
                    ));
                }
                let src_asset = index
                    .assets
                    .iter()
                    .find(|a| path_key(&a.path) == path_key(&nf))
                    .ok_or_else(|| CoreError::NotFound(format!("项目中不存在素材：{nf}")))?;
                let dst_abs = resolve_writable_inside_root(&index.root, &nt)?;
                if dst_abs.exists() {
                    require_explicit(&explicit, "binaryOverwrite", "素材目标覆盖")?;
                }
                let content = if let Some(Some(b)) = overlay.get(&nf) {
                    b.clone()
                } else {
                    std::fs::read(&src_asset.absolute_path)?
                };
                if *update_references {
                    let nf_pk = path_key(&nf);
                    let _ = update_matching_references(
                        index,
                        &base_configs,
                        &mut overlay,
                        |r| r.kind == "assetUse" && path_key(&r.target) == nf_pk,
                        |val, src_path, _| replace_path_reference(val, src_path, &nf, &nt),
                    )?;
                }
                overlay.insert(nt, Some(content));
                overlay.insert(nf, None);
            }
            ChangeOperation::ReplaceAsset {
                target,
                artifact,
                expected_hash,
                artifact_hash,
                bytes,
                overwrite,
                ..
            } => {
                let nt = normalize_mutable_project_path(target, false)?;
                let is_anim = nt.to_ascii_lowercase().ends_with(".rwanim.json");
                if !is_anim && !asset_exts.contains(&ext_lower(&nt)) {
                    return Err(CoreError::Message(format!(
                        "replaceAsset 目标扩展名未列入 assetExtensions 白名单：{nt}"
                    )));
                }
                let target_abs = resolve_writable_inside_root(&index.root, &nt)?;
                let current_bytes: Option<Vec<u8>> = if let Some(ov) = overlay.get(&nt) {
                    ov.clone()
                } else if target_abs.is_file() {
                    Some(std::fs::read(&target_abs)?)
                } else {
                    None
                };
                if let Some(cur) = current_bytes {
                    if !*overwrite {
                        return Err(CoreError::Message(format!(
                            "replaceAsset 目标已存在，必须声明 overwrite=true：{nt}"
                        )));
                    }
                    require_explicit(&explicit, "binaryOverwrite", "素材替换覆盖")?;
                    let Some(exp) = expected_hash else {
                        return Err(CoreError::Message(format!(
                            "replaceAsset 覆盖必须提供 expectedHash：{nt}"
                        )));
                    };
                    if sha256_bytes(&cur) != *exp {
                        return Err(CoreError::Message(format!(
                            "replaceAsset 目标原始哈希不匹配：{nt}"
                        )));
                    }
                } else if expected_hash.is_some() {
                    return Err(CoreError::Message(format!(
                        "replaceAsset 新建目标的 expectedHash 必须为 null：{nt}"
                    )));
                }
                let norm_art = normalize_relative_path(artifact)?;
                let parts: Vec<&str> = norm_art.split('/').collect();
                if parts.len() < 5
                    || parts[0] != ".rwmod"
                    || parts[1] != "plans"
                    || parts[3] != "assets"
                    || plan_id.is_some_and(|pid| parts[2] != pid)
                {
                    return Err(CoreError::Message(format!(
                        "replaceAsset 产物必须位于当前计划的 .rwmod/plans/<planId>/assets/ 下：{norm_art}"
                    )));
                }
                let art_abs = resolve_writable_inside_root(&index.root, &norm_art)?;
                if !art_abs.is_file() {
                    return Err(CoreError::NotFound(format!("replaceAsset 产物不存在：{norm_art}")));
                }
                let art_bytes = std::fs::read(&art_abs)?;
                if art_bytes.len() != *bytes {
                    return Err(CoreError::Message(format!(
                        "replaceAsset 产物大小不匹配：声明 {bytes}，实际 {}",
                        art_bytes.len()
                    )));
                }
                if sha256_bytes(&art_bytes) != *artifact_hash {
                    return Err(CoreError::Message(format!(
                        "replaceAsset 产物哈希不匹配：{norm_art}"
                    )));
                }
                overlay.insert(nt, Some(art_bytes));
            }
            ChangeOperation::MoveConfigFile {
                from,
                to,
                expected_hash,
                update_references,
            } => {
                let nf = normalize_mutable_project_path(from, false)?;
                let nt = normalize_mutable_project_path(to, false)?;
                if path_key(&nf) == path_key(&nt) {
                    return Err(CoreError::Message(
                        "源码源路径与目标路径不能相同或仅大小写不同".to_string(),
                    ));
                }
                if !cfg_exts.contains(&ext_lower(&nf)) || !cfg_exts.contains(&ext_lower(&nt)) {
                    return Err(CoreError::Message(
                        "源码搬迁的源和目标扩展名都必须在 configExtensions/customExtensions 白名单中"
                            .to_string(),
                    ));
                }
                if nf.eq_ignore_ascii_case("rwmod.config.json")
                    || nt.eq_ignore_ascii_case("rwmod.config.json")
                {
                    return Err(CoreError::Message(
                        "不能用 moveConfigFile 搬迁项目配置文件".to_string(),
                    ));
                }
                let nf_pk = path_key(&nf);
                let src = index
                    .config_files
                    .iter()
                    .find(|f| path_key(&f.path) == nf_pk)
                    .ok_or_else(|| CoreError::NotFound(format!("项目中不存在 RWMod 源码：{nf}")))?;
                if src.content_hash != *expected_hash {
                    return Err(CoreError::Message(format!("源码原始哈希不匹配：{nf}")));
                }
                let dst_abs = resolve_writable_inside_root(&index.root, &nt)?;
                if overlay.contains_key(&nt) || dst_abs.exists() {
                    return Err(CoreError::Message(format!("源码搬迁目标已存在：{nt}")));
                }
                let ref_matches_from = |r: &ProjectReference| -> bool {
                    if r.kind != "fileInherits" {
                        return false;
                    }
                    let t = r.target.trim();
                    let stripped = t
                        .strip_prefix("ROOT:")
                        .or_else(|| t.strip_prefix("root:"))
                        .unwrap_or(t)
                        .trim_start_matches('/');
                    path_key(stripped) == nf_pk
                };
                let incoming_cnt = index.references.iter().filter(|r| ref_matches_from(r)).count();
                if !*update_references && incoming_cnt > 0 {
                    return Err(CoreError::Message(format!(
                        "源码仍有 {incoming_cnt} 条继承引用，不能关闭引用更新：{nf}"
                    )));
                }
                if *update_references && incoming_cnt > 0 {
                    let _ = update_matching_references(
                        index,
                        &base_configs,
                        &mut overlay,
                        ref_matches_from,
                        |val, src_path, _| replace_path_reference(val, src_path, &nf, &nt),
                    )?;
                }
                let outgoing_cnt = index
                    .references
                    .iter()
                    .filter(|r| r.kind == "fileInherits" && path_key(&r.path) == nf_pk)
                    .count();
                if !*update_references && outgoing_cnt > 0 {
                    return Err(CoreError::Message(format!(
                        "移动源文件自身还有 {outgoing_cnt} 条相对继承引用，不能关闭引用更新：{nf}"
                    )));
                }
                if *update_references && outgoing_cnt > 0 {
                    let _ = update_matching_references(
                        index,
                        &base_configs,
                        &mut overlay,
                        |r| r.kind == "fileInherits" && path_key(&r.path) == nf_pk,
                        |val, src_path, refs| {
                            refs.iter().fold(val.to_string(), |acc, r| {
                                relocate_config_reference(&acc, src_path, &nt, &r.target)
                            })
                        },
                    )?;
                }
                let moved_bytes = read_current(&nf, &overlay)
                    .ok_or_else(|| CoreError::NotFound(format!("源文件不存在：{nf}")))?;
                overlay.insert(nt, Some(moved_bytes));
                overlay.insert(nf, None);
            }
            ChangeOperation::MigrateVersion {
                from_version,
                to_version,
                to_channel,
                rules,
            } => {
                require_explicit(&explicit, "versionMigration", "版本迁移")?;
                let mut cfg = current_project_cfg(&overlay)?;
                if cfg.target.primary.version != *from_version {
                    return Err(CoreError::Message(format!(
                        "项目当前目标版本为 {}，与迁移起点 {from_version} 不一致",
                        cfg.target.primary.version
                    )));
                }
                let rename_re = Regex::new(r"^rename-key:\[([^\]]+)\]\.([^=]+)=(.+)$").unwrap();
                let replace_re =
                    Regex::new(r"^replace-value:\[([^\]]+)\]\.([^:]+):([^=]+)=(.*)$").unwrap();
                for rule in rules {
                    let mut matched = 0usize;
                    let paths = all_config_paths(&overlay);
                    if let Some(cap) = rename_re.captures(rule) {
                        let (sec, old_k, new_k) = (&cap[1], &cap[2], &cap[3]);
                        for p in paths {
                            let Some(raw) = read_current(&p, &overlay) else { continue };
                            let doc = parse_rwmod(&raw);
                            let mut edits = Vec::new();
                            for node in &doc.nodes {
                                if let CstNode::Property {
                                    section: Some(s),
                                    key,
                                    key_range,
                                    ..
                                } = node
                                {
                                    if s.eq_ignore_ascii_case(sec) && key.eq_ignore_ascii_case(old_k)
                                    {
                                        edits.push(TextEdit::new(
                                            *key_range,
                                            new_k.as_bytes().to_vec(),
                                        ));
                                        matched += 1;
                                    }
                                }
                            }
                            if !edits.is_empty() {
                                overlay.insert(p, Some(render_document(&doc, &edits)?));
                            }
                        }
                    } else if let Some(cap) = replace_re.captures(rule) {
                        let (sec, key, old_v, new_v) = (&cap[1], &cap[2], &cap[3], &cap[4]);
                        for p in paths {
                            let Some(raw) = read_current(&p, &overlay) else { continue };
                            let doc = parse_rwmod(&raw);
                            let mut edits = Vec::new();
                            for node in &doc.nodes {
                                if let CstNode::Property {
                                    section: Some(s),
                                    key: k,
                                    value,
                                    value_range,
                                    ..
                                } = node
                                {
                                    if s.eq_ignore_ascii_case(sec)
                                        && k.eq_ignore_ascii_case(key)
                                        && value == old_v
                                    {
                                        edits.push(TextEdit::new(
                                            *value_range,
                                            new_v.as_bytes().to_vec(),
                                        ));
                                        matched += 1;
                                    }
                                }
                            }
                            if !edits.is_empty() {
                                overlay.insert(p, Some(render_document(&doc, &edits)?));
                            }
                        }
                    } else {
                        return Err(CoreError::Message(format!(
                            "不支持的迁移规则：{rule}。支持 rename-key:[section].old=new 与 replace-value:[section].key:old=new"
                        )));
                    }
                    if matched == 0 {
                        return Err(CoreError::Message(format!(
                            "迁移规则没有匹配任何属性：{rule}"
                        )));
                    }
                }
                let channel = to_channel.clone().or_else(|| {
                    if to_version == "1.15" {
                        Some("stable".to_string())
                    } else {
                        None
                    }
                });
                let Some(channel) = channel else {
                    return Err(CoreError::Message(
                        "旧版或 Beta 迁移必须显式提供 toChannel".to_string(),
                    ));
                };
                if from_version != to_version
                    && !cfg.target.compatibility.iter().any(|v| {
                        v.version == cfg.target.primary.version
                            && v.channel == cfg.target.primary.channel
                    })
                {
                    cfg.target.compatibility.push(cfg.target.primary.clone());
                }
                let parsed_channel: rwmod_schema::GameChannel =
                    serde_json::from_value(json!(channel)).map_err(|_| {
                        CoreError::Message(format!("无效的版本通道：{channel}"))
                    })?;
                cfg.target.primary = GameVersion {
                    version: to_version.clone(),
                    channel: parsed_channel,
                };
                let text = format!("{}\n", serde_json::to_string_pretty(&cfg)?);
                overlay.insert("rwmod.config.json".to_string(), Some(text.into_bytes()));
            }
        }
    }

    // 按最终目标检查，覆盖搬迁、提取和间接改写产生的目录模板。
    if !explicit.contains("globalTemplate") {
        for (path, content) in &overlay {
            if !is_all_units_template(path) {
                continue;
            }
            let key = path_key(path);
            let parent = Path::new(&key).parent().unwrap_or(Path::new(""));
            if content.is_none()
                || !base_configs.contains_key(path)
                || index.references.iter().any(|r| {
                    if r.property_key.as_deref() != Some("@all-units.template")
                        || r.kind != "fileInherits"
                    {
                        return false;
                    }
                    let inherited = path_key(&r.target);
                    inherited != key && Path::new(&inherited).starts_with(parent)
                })
            {
                require_explicit(
                    &explicit,
                    "globalTemplate",
                    &format!("变更目录全局模板 {path}"),
                )?;
            }
        }
    }
    if operations
        .iter()
        .any(|op| matches!(op, ChangeOperation::EnableWritePermission))
    {
        let mut edited = false;
        for (path, after) in &overlay {
            if path != PROJECT_CONFIG_FILENAME
                && read_optional_file(&transaction_target(index, path)?)?.as_ref() != after.as_ref()
            {
                edited = true;
                break;
            }
        }
        if !edited {
            return Err(CoreError::Message(
                "enableWritePermission 必须与至少一个实际编辑操作同计划".into(),
            ));
        }
    }
    Ok(overlay)
}

// 与 Node 共用登记位置。状态缓存可能被清理，不能只检查项目内标志。
fn require_native_hook_support(root: &Path, has_evidence: bool) -> Result<(), CoreError> {
    let marker = resolve_writable_inside_root(root, ".rwmod/hooks-state/enabled")?;
    let mut active = has_evidence || marker.try_exists()?;
    let home = std::env::var_os("RWMOD_HOOKS_HOME").map(PathBuf::from).or_else(|| {
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|p| PathBuf::from(p).join(".rwmod-toolkit/hooks"))
    });
    if let Some(home) = home {
        let key = root.to_string_lossy();
        let key = if cfg!(windows) { key.replace('\\', "/").to_lowercase() } else { key.into_owned() };
        let path = home.join(format!("{}.json", sha256_str(&key)));
        if let Some(bytes) = read_optional_file(&path)? {
            let registry: Value = serde_json::from_slice(&bytes)?;
            active |= registry["packages"].as_array().is_none_or(|items| {
                items.iter().any(|pkg| pkg["enabled"].as_bool() != Some(false))
            });
        }
    }
    if active {
        return Err(CoreError::HooksUnsupported);
    }
    Ok(())
}

pub fn prepare_change_plan(
    index: &ProjectIndex,
    intent: &str,
    operations: Vec<ChangeOperation>,
    metadata: BTreeMap<String, Value>,
) -> Result<ChangePlan, CoreError> {
    require_native_hook_support(&index.root, metadata.contains_key("hooks"))?;
    if operations.is_empty() {
        return Err(CoreError::Message("变更计划至少需要一条操作".to_string()));
    }
    check_forbidden_knowledge_writes(&operations)?;
    let created_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let plan_id = make_stable_id(
        "change-plan",
        &json!({
            "projectId": index.config.project_id,
            "baseProjectHash": index.project_hash,
            "intent": intent,
            "operations": operations,
        }),
    );
    let overlay = simulate_operations_with_context(index, &operations, &metadata, Some(&plan_id))?;
    let candidate = validate_candidate(index, &overlay)?;

    let mut metadata = metadata;
    let mut changed_paths: Vec<String> = overlay.keys().cloned().collect();
    changed_paths.sort_by(|a, b| cmp_en(a, b));
    let mut base_hashes: HashMap<String, String> = HashMap::new();
    for f in &index.config_files {
        base_hashes.insert(path_key(&f.path), f.content_hash.clone());
    }
    for a in &index.assets {
        base_hashes.insert(path_key(&a.path), a.content_hash.clone());
    }
    let files_meta: Vec<Value> = changed_paths
        .iter()
        .map(|p| {
            let before_hash = base_hashes.get(&path_key(p)).cloned();
            let after_bytes = overlay.get(p).and_then(Option::as_ref);
            let after_hash = after_bytes.map(|b| sha256_bytes(b));
            let kind = match (before_hash.is_some(), after_hash.is_some()) {
                (false, true) => "created",
                (true, false) => "deleted",
                _ => "modified",
            };
            json!({
                "path": p,
                "kind": kind,
                "beforeHash": before_hash,
                "afterHash": after_hash,
            })
        })
        .collect();

    let count_sev = |diags: &[Diagnostic]| -> Value {
        let mut e = 0usize;
        let mut w = 0usize;
        let mut i = 0usize;
        for d in diags {
            match d.severity {
                DiagnosticSeverity::Error => e += 1,
                DiagnosticSeverity::Warning => w += 1,
                DiagnosticSeverity::Info => i += 1,
            }
        }
        json!({ "error": e, "warning": w, "info": i })
    };
    let baseline_ids: HashSet<&str> = index
        .diagnostics
        .iter()
        .map(|d| d.diagnostic_id.as_str())
        .collect();
    let candidate_ids: HashSet<&str> = candidate
        .diagnostics
        .iter()
        .map(|d| d.diagnostic_id.as_str())
        .collect();
    let new_diags: Vec<Diagnostic> = candidate
        .diagnostics
        .iter()
        .filter(|d| !baseline_ids.contains(d.diagnostic_id.as_str()))
        .cloned()
        .collect();
    let resolved_diags: Vec<Diagnostic> = index
        .diagnostics
        .iter()
        .filter(|d| !candidate_ids.contains(d.diagnostic_id.as_str()) && d.code != "RWMOD_ASSET_ORPHAN")
        .cloned()
        .collect();
    let error_count = candidate
        .diagnostics
        .iter()
        .filter(|d| d.severity == DiagnosticSeverity::Error)
        .count();
    let engine_fatal_count = candidate
        .diagnostics
        .iter()
        .filter(|d| d.engine_fatal == Some(true))
        .count();

    metadata.insert(
        "preflight".to_string(),
        json!({
            "ok": true,
            "projectHash": candidate.project_hash,
            "changedPaths": changed_paths,
            "files": files_meta,
            "diagnosticCount": candidate.diagnostics.len(),
            "errorCount": error_count,
            "engineFatalCount": engine_fatal_count,
            "diagnosticsBySeverity": count_sev(&candidate.diagnostics),
            "newDiagnosticCount": new_diags.len(),
            "resolvedDiagnosticCount": resolved_diags.len(),
            "newDiagnosticsBySeverity": count_sev(&new_diags),
            "resolvedDiagnosticsBySeverity": count_sev(&resolved_diags),
        }),
    );

    let mut plan = ChangePlan {
        schema_version: SCHEMA_VERSION.to_string(),
        plan_id,
        project_id: index.config.project_id.clone(),
        base_project_hash: index.project_hash.clone(),
        plan_hash: String::new(),
        created_at,
        intent: intent.to_string(),
        operations,
        baseline_diagnostics: index.diagnostics.clone(),
        metadata,
    };
    plan.plan_hash = compute_change_plan_hash(&plan)?;
    Ok(plan)
}

fn validate_candidate(
    index: &ProjectIndex,
    overlay: &ChangeOverlay,
) -> Result<ProjectIndex, CoreError> {
    let candidate = scan_project_with_overlay(
        &index.config_path,
        ScanOptions {
            include_orphan_asset_diagnostics: false,
        },
        Some(overlay),
    )?;
    let baseline_ids: HashSet<_> = index
        .diagnostics
        .iter()
        .map(|d| d.diagnostic_id.as_str())
        .collect();
    if let Some(first) = candidate.diagnostics.iter().find(|d| {
        d.severity == DiagnosticSeverity::Error && !baseline_ids.contains(d.diagnostic_id.as_str())
    }) {
        return Err(CoreError::Message(format!(
            "变更计划预检发现新增错误：[{}] {}",
            first.code, first.message
        )));
    }
    Ok(candidate)
}

pub fn resolve_change_plan_output(root: &Path, output: &Path) -> Result<PathBuf, CoreError> {
    let root = canonicalize_clean(root)?;
    let relative = if output.is_absolute() {
        output
            .strip_prefix(&root)
            .map_err(|_| CoreError::Message("计划路径不在模组根目录内".into()))?
    } else {
        output
    };
    let path = normalize_relative_path(&relative.to_string_lossy())?;
    if !path.starts_with(".rwmod/plans/")
        || !path.to_ascii_lowercase().ends_with(".json")
        || path
            .split('/')
            .any(|part| part.contains(':') || part.ends_with(['.', ' ']))
    {
        return Err(CoreError::Message(
            "计划产物必须写入模组根内 .rwmod/plans/ 且使用 .json 扩展名".into(),
        ));
    }
    let target = resolve_writable_inside_root(&root, &path)?;
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() => Ok(target),
        Ok(_) => Err(CoreError::Message("计划产物目标必须是普通文件".into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(target),
        Err(error) => Err(error.into()),
    }
}

pub fn save_change_plan(root: &Path, output: &Path, plan: &ChangePlan) -> Result<(), CoreError> {
    let target = resolve_change_plan_output(root, output)?;
    atomic_write(
        &target,
        format!("{}\n", canonical_json(&serde_json::to_value(plan)?)).as_bytes(),
    )
}

type ChangeOverlay = HashMap<String, Option<Vec<u8>>>;

fn read_optional_file(target: &Path) -> Result<Option<Vec<u8>>, CoreError> {
    match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.is_file() => Ok(Some(std::fs::read(target)?)),
        Ok(_) => Err(CoreError::Message(format!(
            "目标不是普通文件：{}",
            target.display()
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn transaction_target(index: &ProjectIndex, path: &str) -> Result<PathBuf, CoreError> {
    if path.eq_ignore_ascii_case(PROJECT_CONFIG_FILENAME) {
        Ok(index.config_path.clone())
    } else {
        resolve_writable_inside_root(&index.root, path)
    }
}

fn write_content(
    target: &Path,
    content: Option<&[u8]>,
    transaction_id: &str,
) -> Result<(), CoreError> {
    if let Some(content) = content {
        // 恢复命令可按事务 ID 找到中断写入留下的临时文件。
        let mut tmp_name = target.file_name().unwrap_or_default().to_os_string();
        tmp_name.push(format!(".rwmod-tmp-{transaction_id}"));
        return atomic_write_with_temp(target, &target.with_file_name(tmp_name), content);
    }
    match std::fs::remove_file(target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

impl HistoryManifest {
    fn new(index: &ProjectIndex, kind: &str, intent: String) -> Self {
        Self {
            schema_version: SCHEMA_VERSION.to_string(),
            transaction_id: Uuid::new_v4().to_string(),
            project_id: index.config.project_id.clone(),
            kind: kind.to_string(),
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            project_hash: index.project_hash.clone(),
            plan_id: None,
            plan_hash: None,
            phase: Some("prepared".into()),
            after_project_hash: None,
            restored_transaction_id: None,
            intent,
            entries: Vec::new(),
        }
    }
}

fn save_manifest(path: &Path, manifest: &HistoryManifest) -> Result<(), CoreError> {
    atomic_write(
        path,
        format!("{}\n", serde_json::to_string_pretty(manifest)?).as_bytes(),
    )
}

// 两个入口都只提交已备份的清单，逐文件重验原值，保留已完成数供失败回滚。
fn write_prepared(
    index: &ProjectIndex,
    manifest: &HistoryManifest,
    overlay: &ChangeOverlay,
    committed: &mut usize,
) -> Result<(), CoreError> {
    let mut paths = HashSet::new();
    for entry in &manifest.entries {
        let path = normalize_mutable_project_path(&entry.path, true)?;
        let staged = overlay
            .get(&path)
            .ok_or_else(|| CoreError::Message(format!("缺少暂存文件：{path}")))?;
        if path != entry.path
            || !paths.insert(path_key(&path))
            || entry.after_content_hash.as_ref() != Some(&staged.as_deref().map(sha256_bytes))
        {
            return Err(CoreError::Message(format!(
                "暂存内容与事务记录不符：{path}"
            )));
        }
    }
    for entry in &manifest.entries {
        let target = transaction_target(index, &entry.path)?;
        let original = read_optional_file(&target)?;
        if entry.existed != original.is_some()
            || original.as_deref().map(sha256_bytes) != entry.content_hash
        {
            return Err(CoreError::Message(format!(
                "事务文件在写入前发生外部改写：{}",
                entry.path
            )));
        }
        write_content(
            &target,
            overlay[&entry.path].as_deref(),
            &manifest.transaction_id,
        )?;
        *committed += 1;
    }
    for entry in &manifest.entries {
        let target = transaction_target(index, &entry.path)?;
        if read_optional_file(&target)?.as_deref() != overlay[&entry.path].as_deref() {
            return Err(CoreError::Message(format!(
                "事务写入后的文件内容不一致：{}",
                entry.path
            )));
        }
    }
    Ok(())
}

pub fn commit_prepared(
    index: &ProjectIndex,
    id: &str,
    overlay: &ChangeOverlay,
) -> Result<(), CoreError> {
    if !index.root.is_absolute()
        || !index.config_path.is_absolute()
        || Uuid::parse_str(id).ok().map(|v| v.to_string()).as_deref() != Some(id)
    {
        return Err(CoreError::Message("项目快照或事务 ID 无效".into()));
    }
    let lock = resolve_writable_inside_root(&index.root, ".rwmod/locks/write.lock")?;
    let owner: Value = serde_json::from_slice(&std::fs::read(lock)?)?;
    if owner["pid"] != std::process::id()
        || !matches!(
            owner["operation"].as_str(),
            Some("applyChangePlan" | "restoreHistoryTransaction")
        )
    {
        return Err(CoreError::Message("当前进程未持有项目写事务锁".into()));
    }
    let path =
        resolve_writable_inside_root(&index.root, &format!("{HISTORY_DIR}/{id}/manifest.json"))?;
    let manifest: HistoryManifest = serde_json::from_slice(&std::fs::read(path)?)?;
    if manifest.phase.as_deref() != Some("prepared")
        || manifest.transaction_id != id
        || manifest.project_id != index.config.project_id
        || manifest.project_hash != index.project_hash
        || manifest.schema_version != SCHEMA_VERSION
        || manifest.entries.len() != overlay.len()
    {
        return Err(CoreError::Message("待写事务与项目基线不一致".into()));
    }
    let mut committed = 0;
    write_prepared(index, &manifest, overlay, &mut committed)
}

fn run_transaction(
    index: &ProjectIndex,
    overlay: &ChangeOverlay,
    expected_before: &HashMap<String, Option<String>>,
    expected_after: &str,
    manifest: &mut HistoryManifest,
) -> Result<ApplyChangeResult, CoreError> {
    let tx_dir =
        resolve_writable_inside_root(&index.root, HISTORY_DIR)?.join(&manifest.transaction_id);
    let manifest_path = tx_dir.join("manifest.json");
    let mut paths: Vec<_> = overlay.keys().cloned().collect();
    paths.sort_by(|a, b| cmp_en(a, b));
    let indexed_hashes: HashMap<_, _> = index
        .config_files
        .iter()
        .map(|file| (path_key(&file.path), &file.content_hash))
        .chain(
            index
                .assets
                .iter()
                .map(|asset| (path_key(&asset.path), &asset.content_hash)),
        )
        .collect();
    let mut backups = Vec::new();
    let mut targets = HashSet::new();
    for path in paths {
        let key = path_key(&path);
        if !targets.insert(key.clone()) {
            return Err(CoreError::Message(format!("事务内目标路径重复：{path}")));
        }
        let target = transaction_target(index, &path)?;
        let before = read_optional_file(&target)?;
        let before_hash = before.as_deref().map(sha256_bytes);
        if indexed_hashes
            .get(&key)
            .is_some_and(|hash| Some(*hash) != before_hash.as_ref())
            || expected_before
                .get(&key)
                .is_some_and(|expected| expected != &before_hash)
        {
            return Err(CoreError::Message(format!(
                "事务目标在备份前发生外部改写：{path}"
            )));
        }
        let after = overlay[&path].as_deref();
        if before.as_deref() == after {
            continue;
        }
        let backup_path = before_hash.as_ref().map(|hash| format!("files/{hash}"));
        manifest.entries.push(HistoryEntry {
            path,
            existed: before.is_some(),
            content_hash: before_hash,
            backup_path,
            after_content_hash: Some(after.map(sha256_bytes)),
        });
        backups.push((target, before, after));
    }
    for (entry, (_, before, _)) in manifest.entries.iter().zip(&backups) {
        if let (Some(path), Some(bytes)) = (&entry.backup_path, before) {
            let backup = tx_dir.join(path);
            if !backup.is_file() {
                atomic_write(&backup, bytes)?;
            }
        }
    }
    let changed_paths = manifest
        .entries
        .iter()
        .map(|entry| entry.path.clone())
        .collect();
    save_manifest(&manifest_path, manifest)?;

    let mut committed = 0;
    let committed_result: Result<ProjectIndex, CoreError> = (|| {
        write_prepared(index,manifest,overlay,&mut committed)?;
        let after = scan_project(&index.config_path, ScanOptions::default())?;
        if after.project_hash != expected_after {
            return Err(CoreError::Message("应用后的项目哈希与预检不一致".into()));
        }
        manifest.phase = Some("applied".into());
        manifest.after_project_hash = Some(after.project_hash.clone());
        save_manifest(&manifest_path, manifest)?;
        Ok(after)
    })();
    match committed_result {
        Ok(after) => Ok(ApplyChangeResult {
            applied: true,
            rolled_back: false,
            transaction_id: manifest.transaction_id.clone(),
            changed_paths,
            diagnostics: after.diagnostics,
            regressions: Vec::new(),
            project_hash: after.project_hash,
            failure: None,
        }),
        Err(error) => {
            let mut failures = Vec::new();
            for (target, before, after) in backups[..committed].iter().rev() {
                let rollback: Result<(), CoreError> = (|| {
                    let current = read_optional_file(target)?;
                    if current == *before {
                        return Ok(());
                    }
                    if current.as_deref() != *after {
                        return Err(CoreError::Message("目标出现外部改写".into()));
                    }
                    write_content(target, before.as_deref(), &manifest.transaction_id)?;
                    if read_optional_file(target)? != *before {
                        return Err(CoreError::Message("恢复后内容不一致".into()));
                    }
                    Ok(())
                })();
                if let Err(error) = rollback {
                    failures.push(format!("{}：{error}", target.display()));
                }
            }
            let current = scan_project(&index.config_path, ScanOptions::default());
            let (project_hash, diagnostics) = match current {
                Ok(current) => (current.project_hash, current.diagnostics),
                Err(_) => (String::new(), Vec::new()),
            };
            manifest.phase = Some("prepared".into());
            manifest.after_project_hash = None;
            if failures.is_empty() {
                manifest.phase = Some("rolledBack".into());
                manifest.after_project_hash =
                    (!project_hash.is_empty()).then(|| project_hash.clone());
                if let Err(error) = save_manifest(&manifest_path, manifest) {
                    failures.push(error.to_string());
                }
            }
            let rolled_back = failures.is_empty();
            let failure = if rolled_back {
                error.to_string()
            } else {
                format!(
                    "{error}；事务 {} 回滚未完成：{}",
                    manifest.transaction_id,
                    failures.join("；")
                )
            };
            Ok(ApplyChangeResult {
                applied: false,
                rolled_back,
                transaction_id: manifest.transaction_id.clone(),
                changed_paths,
                project_hash,
                diagnostics,
                regressions: Vec::new(),
                failure: Some(failure),
            })
        }
    }
}

pub fn apply_change_plan(
    project_path: &Path,
    plan: &ChangePlan,
    authorized_plan_hash: Option<&str>,
) -> Result<ApplyChangeResult, CoreError> {
    if compute_change_plan_hash(plan)? != plan.plan_hash {
        return Err(CoreError::Message("变更计划哈希校验失败".into()));
    }
    let loaded = load_project_config(
        project_path,
        LoadProjectConfigOptions {
            allow_missing: true,
            search_parents: true,
        },
    )?;
    let _lock = ProjectWriteLock::acquire(&loaded.root, "applyChangePlan")?;
    require_native_hook_support(&canonicalize_clean(&loaded.root)?, plan.metadata.contains_key("hooks"))?;
    let config_before = read_optional_file(&loaded.config_path)?;
    let index = scan_project(&loaded.config_path, ScanOptions::default())?;
    if canonicalize_clean(&loaded.root)? != index.root
        || index.config.project_id != plan.project_id
        || index.project_hash != plan.base_project_hash
    {
        return Err(CoreError::Message(
            "变更计划项目或基线哈希失效，请重新生成计划".into(),
        ));
    }
    if !index.config.permissions.write && authorized_plan_hash != Some(plan.plan_hash.as_str()) {
        return Err(CoreError::Message(
            "permissions.write=false，必须传入精确的 --authorize-write <planHash> 才能写入".into(),
        ));
    }
    check_forbidden_knowledge_writes(&plan.operations)?;
    let overlay = simulate_operations_with_context(
        &index,
        &plan.operations,
        &plan.metadata,
        Some(&plan.plan_id),
    )?;
    let candidate = validate_candidate(&index, &overlay)?;
    let mut manifest = HistoryManifest::new(&index, "change", plan.intent.clone());
    manifest.plan_id = Some(plan.plan_id.clone());
    manifest.plan_hash = Some(plan.plan_hash.clone());
    let mut expected_before: HashMap<_, _> = plan
        .operations
        .iter()
        .filter_map(|operation| match operation {
            ChangeOperation::CreateUnit { path, .. } => Some((path_key(path), None)),
            ChangeOperation::ReplaceConfigFile {
                path,
                expected_hash,
                ..
            } => Some((path_key(path), expected_hash.clone())),
            _ => None,
        })
        .collect();
    expected_before.insert(
        PROJECT_CONFIG_FILENAME.to_string(),
        config_before.as_deref().map(sha256_bytes),
    );
    run_transaction(
        &index,
        &overlay,
        &expected_before,
        &candidate.project_hash,
        &mut manifest,
    )
}

pub fn list_history(project_path: &Path) -> Result<Vec<HistoryManifest>, CoreError> {
    let loaded = crate::config::load_project_config(
        project_path,
        crate::config::LoadProjectConfigOptions {
            allow_missing: true,
            search_parents: true,
        },
    )?;
    let history_root = loaded.root.join(HISTORY_DIR);
    if !history_root.is_dir() {
        return Ok(Vec::new());
    }
    let mut manifests = Vec::new();
    for entry in std::fs::read_dir(&history_root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let manifest_path = entry.path().join("manifest.json");
        if manifest_path.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
                if let Ok(m) = serde_json::from_str::<HistoryManifest>(&raw) {
                    manifests.push(m);
                }
            }
        }
    }
    manifests.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(manifests)
}

pub fn restore_history(
    project_path: &Path,
    transaction_id: &str,
) -> Result<HistoryManifest, CoreError> {
    if Uuid::parse_str(transaction_id)
        .map(|id| id.to_string())
        .ok()
        .as_deref()
        != Some(transaction_id)
    {
        return Err(CoreError::Message("历史事务 ID 无效".into()));
    }
    let loaded = load_project_config(project_path, LoadProjectConfigOptions::default())?;
    let _lock = ProjectWriteLock::acquire(&loaded.root, "restoreHistoryTransaction")?;
    require_native_hook_support(&canonicalize_clean(&loaded.root)?, false)?;
    let index = scan_project(&loaded.config_path, ScanOptions::default())?;
    if canonicalize_clean(&loaded.root)? != index.root || !index.config.permissions.write {
        return Err(CoreError::Message(
            "历史恢复要求当前项目启用写入权限".into(),
        ));
    }
    let manifest_path = resolve_writable_inside_root(
        &index.root,
        &format!("{HISTORY_DIR}/{transaction_id}/manifest.json"),
    )?;
    let manifest: HistoryManifest = serde_json::from_slice(&std::fs::read(&manifest_path)?)?;
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.transaction_id != transaction_id
        || manifest.project_id != index.config.project_id
        || !matches!(manifest.kind.as_str(), "change" | "restore")
        || !matches!(
            manifest.phase.as_deref(),
            None | Some("applied" | "rolledBack")
        )
    {
        return Err(CoreError::Message(
            "历史事务身份或状态无效，未完成事务请使用 history recover".into(),
        ));
    }
    let mut staged = HashMap::new();
    for entry in &manifest.entries {
        let path = normalize_mutable_project_path(&entry.path, true)?;
        let content = if entry.existed {
            let backup = entry
                .backup_path
                .as_deref()
                .ok_or_else(|| CoreError::Message(format!("历史条目缺少备份：{path}")))?;
            let backup = normalize_relative_path(backup)?;
            if !backup.starts_with("files/") {
                return Err(CoreError::Message(format!("历史备份路径无效：{path}")));
            }
            let target = resolve_writable_inside_root(
                &index.root,
                &format!("{HISTORY_DIR}/{transaction_id}/{backup}"),
            )?;
            let bytes = std::fs::read(target)?;
            if entry.content_hash.as_deref() != Some(sha256_bytes(&bytes).as_str()) {
                return Err(CoreError::Message(format!(
                    "历史备份内容哈希不匹配：{path}"
                )));
            }
            Some(bytes)
        } else {
            None
        };
        if staged.insert(path, content).is_some() {
            return Err(CoreError::Message("历史记录包含重复目标".into()));
        }
    }
    let candidate =
        scan_project_with_overlay(&index.config_path, ScanOptions::default(), Some(&staged))?;
    let mut safety = HistoryManifest::new(
        &index,
        "restore",
        format!("恢复事务 {transaction_id} 前的安全快照"),
    );
    safety.restored_transaction_id = Some(transaction_id.into());
    let result = run_transaction(
        &index,
        &staged,
        &HashMap::new(),
        &candidate.project_hash,
        &mut safety,
    )?;
    if !result.applied {
        return Err(CoreError::Message(format!(
            "恢复失败，安全快照 {}：{}",
            safety.transaction_id,
            result.failure.unwrap_or_default()
        )));
    }
    Ok(safety)
}

/// 检查变更计划在当前项目基线上的文件差异、有效继承属性变化与诊断增减。
pub fn inspect_change_plan(
    index: &ProjectIndex,
    plan: &ChangePlan,
    path_filter: Option<&str>,
    section_filter: Option<&str>,
) -> Result<Value, CoreError> {
    if plan.project_id != index.config.project_id
        || plan.plan_hash != compute_change_plan_hash(plan)?
    {
        return Err(CoreError::Message("变更计划项目或哈希不匹配".to_string()));
    }
    if plan.base_project_hash != index.project_hash {
        return Err(CoreError::Message(
            "当前项目哈希与变更计划基线不匹配".to_string(),
        ));
    }
    let overlay = simulate_operations_with_context(
        index,
        &plan.operations,
        &plan.metadata,
        Some(&plan.plan_id),
    )?;
    let after = scan_project_with_overlay(
        &index.config_path,
        ScanOptions {
            include_orphan_asset_diagnostics: false,
        },
        Some(&overlay),
    )?;

    let mut changed_paths: Vec<String> = overlay.keys().cloned().collect();
    changed_paths.sort_by(|a, b| cmp_en(a, b));
    let files: Vec<Value> = changed_paths
        .iter()
        .map(|p| {
            let before_hash = index
                .config_files
                .iter()
                .find(|f| f.path == *p)
                .map(|f| f.content_hash.clone())
                .or_else(|| {
                    index
                        .assets
                        .iter()
                        .find(|a| a.path == *p)
                        .map(|a| a.content_hash.clone())
                });
            let after_hash = overlay
                .get(p)
                .and_then(|o| o.as_ref().map(|b| sha256_bytes(b)));
            json!({
                "path": p,
                "beforeHash": before_hash,
                "afterHash": after_hash,
            })
        })
        .collect();

    let mut diff = crate::project_diff::diff_project_indexes(index, &after)?;
    if let Some(pf) = path_filter {
        let pk = path_key(pf);
        diff.effective.retain(|e| path_key(&e.path) == pk);
    }
    if let Some(sf) = section_filter {
        let sl = sf.to_lowercase();
        for eff in &mut diff.effective {
            eff.properties.retain(|prop| {
                prop.key
                    .split('\0')
                    .next()
                    .is_some_and(|s| s == sl)
            });
        }
        diff.effective.retain(|e| !e.properties.is_empty());
    }

    let before_ids: HashSet<&str> = index
        .diagnostics
        .iter()
        .map(|d| d.diagnostic_id.as_str())
        .collect();
    let after_ids: HashSet<&str> = after
        .diagnostics
        .iter()
        .map(|d| d.diagnostic_id.as_str())
        .collect();
    let new_diags: Vec<&Diagnostic> = after
        .diagnostics
        .iter()
        .filter(|d| !before_ids.contains(d.diagnostic_id.as_str()))
        .collect();
    let resolved_count = index
        .diagnostics
        .iter()
        .filter(|d| !after_ids.contains(d.diagnostic_id.as_str()))
        .count();

    Ok(json!({
        "planId": plan.plan_id,
        "planHash": plan.plan_hash,
        "projectId": index.config.project_id,
        "beforeProjectHash": index.project_hash,
        "afterProjectHash": after.project_hash,
        "changedPaths": changed_paths,
        "files": files,
        "effectiveChanges": diff.effective,
        "newDiagnosticCount": new_diags.len(),
        "resolvedDiagnosticCount": resolved_count,
        "newDiagnostics": new_diags,
    }))
}
