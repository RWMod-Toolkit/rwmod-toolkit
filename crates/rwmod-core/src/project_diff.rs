//! 项目静态索引差异对比（文件、素材、符号、引用、诊断与有效继承属性）。

use crate::effective::{resolve_effective, EffectiveIndex, EffectiveLookups};
use crate::error::CoreError;
use crate::types::{ProjectIndex, ProjectReference, ProjectSymbol};
use rwmod_schema::{canonical_json, cmp_en, Diagnostic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDiffItem {
    pub kind: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePropertyDiff {
    pub path: String,
    pub properties: Vec<ProjectDiffItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDiffResult {
    pub project_id: String,
    pub before_project_hash: String,
    pub after_project_hash: String,
    pub files: Vec<ProjectDiffItem>,
    pub assets: Vec<ProjectDiffItem>,
    pub symbols: Vec<ProjectDiffItem>,
    pub references: Vec<ProjectDiffItem>,
    pub diagnostics: Vec<ProjectDiffItem>,
    pub effective: Vec<EffectivePropertyDiff>,
    pub changed: bool,
}

fn map_diff(before: &HashMap<String, Value>, after: &HashMap<String, Value>) -> Vec<ProjectDiffItem> {
    let mut keys: Vec<&String> = before
        .keys()
        .chain(after.keys())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    keys.sort_by(|a, b| cmp_en(a, b));

    let mut out = Vec::new();
    for key in keys {
        match (before.get(key), after.get(key)) {
            (None, Some(a)) => out.push(ProjectDiffItem {
                kind: "added".to_string(),
                key: key.clone(),
                before: None,
                after: Some(a.clone()),
            }),
            (Some(b), None) => out.push(ProjectDiffItem {
                kind: "removed".to_string(),
                key: key.clone(),
                before: Some(b.clone()),
                after: None,
            }),
            (Some(b), Some(a)) if canonical_json(b) != canonical_json(a) => {
                out.push(ProjectDiffItem {
                    kind: "modified".to_string(),
                    key: key.clone(),
                    before: Some(b.clone()),
                    after: Some(a.clone()),
                });
            }
            _ => {}
        }
    }
    out
}

fn symbol_val(s: &ProjectSymbol) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("kind".to_string(), json!(s.kind));
    obj.insert("name".to_string(), json!(s.name));
    obj.insert("path".to_string(), json!(s.path));
    if let Some(sec) = &s.section {
        obj.insert("section".to_string(), json!(sec));
    }
    obj.insert("metadata".to_string(), json!(s.metadata));
    Value::Object(obj)
}

fn ref_val(r: &ProjectReference) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("kind".to_string(), json!(r.kind));
    obj.insert("path".to_string(), json!(r.path));
    if let Some(pk) = &r.property_key {
        obj.insert("propertyKey".to_string(), json!(pk));
    }
    obj.insert("target".to_string(), json!(r.target));
    if let Some(tk) = &r.target_kind {
        obj.insert("targetKind".to_string(), json!(tk));
    }
    obj.insert("external".to_string(), json!(r.external));
    obj.insert("resolvedSymbolIds".to_string(), json!(r.resolved_symbol_ids));
    Value::Object(obj)
}

fn diag_val(d: &Diagnostic) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("code".to_string(), json!(d.code));
    obj.insert("category".to_string(), json!(d.category));
    obj.insert("severity".to_string(), json!(d.severity));
    if let Some(ef) = d.engine_fatal {
        obj.insert("engineFatal".to_string(), json!(ef));
    }
    obj.insert("message".to_string(), json!(d.message));
    if let Some(p) = &d.path {
        obj.insert("path".to_string(), json!(p));
    }
    if let Some(sid) = &d.spec_id {
        obj.insert("specId".to_string(), json!(sid));
    }
    obj.insert("existing".to_string(), json!(d.existing));
    obj.insert("details".to_string(), json!(d.details));
    Value::Object(obj)
}

pub fn diff_project_indexes(
    before: &ProjectIndex,
    after: &ProjectIndex,
) -> Result<ProjectDiffResult, CoreError> {
    if before.config.project_id != after.config.project_id {
        return Err(CoreError::Message(format!(
            "只能比较同一 projectId：{} 与 {}",
            before.config.project_id, after.config.project_id
        )));
    }

    let files_before: HashMap<String, Value> = before
        .config_files
        .iter()
        .map(|f| (f.path.clone(), json!({ "hash": f.content_hash, "size": f.size })))
        .collect();
    let files_after: HashMap<String, Value> = after
        .config_files
        .iter()
        .map(|f| (f.path.clone(), json!({ "hash": f.content_hash, "size": f.size })))
        .collect();
    let files = map_diff(&files_before, &files_after);

    let assets_before: HashMap<String, Value> = before
        .assets
        .iter()
        .map(|a| (a.path.clone(), json!({ "hash": a.content_hash, "size": a.size })))
        .collect();
    let assets_after: HashMap<String, Value> = after
        .assets
        .iter()
        .map(|a| (a.path.clone(), json!({ "hash": a.content_hash, "size": a.size })))
        .collect();
    let assets = map_diff(&assets_before, &assets_after);

    let syms_before: HashMap<String, Value> = before
        .symbols
        .iter()
        .map(|s| (s.symbol_id.clone(), symbol_val(s)))
        .collect();
    let syms_after: HashMap<String, Value> = after
        .symbols
        .iter()
        .map(|s| (s.symbol_id.clone(), symbol_val(s)))
        .collect();
    let symbols = map_diff(&syms_before, &syms_after);

    let refs_before: HashMap<String, Value> = before
        .references
        .iter()
        .map(|r| (r.reference_id.clone(), ref_val(r)))
        .collect();
    let refs_after: HashMap<String, Value> = after
        .references
        .iter()
        .map(|r| (r.reference_id.clone(), ref_val(r)))
        .collect();
    let references = map_diff(&refs_before, &refs_after);

    let diags_before: HashMap<String, Value> = before
        .diagnostics
        .iter()
        .map(|d| (d.diagnostic_id.clone(), diag_val(d)))
        .collect();
    let diags_after: HashMap<String, Value> = after
        .diagnostics
        .iter()
        .map(|d| (d.diagnostic_id.clone(), diag_val(d)))
        .collect();
    let diagnostics = map_diff(&diags_before, &diags_after);

    let before_inis: HashSet<&str> = before
        .config_files
        .iter()
        .filter(|f| f.path.to_ascii_lowercase().ends_with(".ini"))
        .map(|f| f.path.as_str())
        .collect();
    let after_inis: HashSet<&str> = after
        .config_files
        .iter()
        .filter(|f| f.path.to_ascii_lowercase().ends_with(".ini"))
        .map(|f| f.path.as_str())
        .collect();
    let mut common_inis: Vec<&str> = before_inis.intersection(&after_inis).copied().collect();
    common_inis.sort_by(|a, b| cmp_en(a, b));

    let eff_before_idx = EffectiveIndex {
        config: &before.config,
        config_files: &before.config_files,
        references: &before.references,
    };
    let eff_after_idx = EffectiveIndex {
        config: &after.config,
        config_files: &after.config_files,
        references: &after.references,
    };
    let lookups_before = EffectiveLookups::build(&eff_before_idx);
    let lookups_after = EffectiveLookups::build(&eff_after_idx);

    let mut effective = Vec::new();
    for path in common_inis {
        let (Ok(eb), Ok(ea)) = (
            resolve_effective(&eff_before_idx, &lookups_before, path, None),
            resolve_effective(&eff_after_idx, &lookups_after, path, None),
        ) else {
            continue;
        };
        let mb: HashMap<String, Value> = eb
            .properties
            .into_iter()
            .map(|p| {
                (
                    format!("{}\0{}", p.section.to_lowercase(), p.key.to_lowercase()),
                    json!({ "section": p.section, "key": p.key, "value": p.value }),
                )
            })
            .collect();
        let ma: HashMap<String, Value> = ea
            .properties
            .into_iter()
            .map(|p| {
                (
                    format!("{}\0{}", p.section.to_lowercase(), p.key.to_lowercase()),
                    json!({ "section": p.section, "key": p.key, "value": p.value }),
                )
            })
            .collect();
        let props = map_diff(&mb, &ma);
        if !props.is_empty() {
            effective.push(EffectivePropertyDiff {
                path: path.to_string(),
                properties: props,
            });
        }
    }

    let changed = !files.is_empty()
        || !assets.is_empty()
        || !symbols.is_empty()
        || !references.is_empty()
        || !diagnostics.is_empty()
        || !effective.is_empty();

    Ok(ProjectDiffResult {
        project_id: before.config.project_id.clone(),
        before_project_hash: before.project_hash.clone(),
        after_project_hash: after.project_hash.clone(),
        files,
        assets,
        symbols,
        references,
        diagnostics,
        effective,
        changed,
    })
}
