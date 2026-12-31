//! 原生 CLI 和 MCP 共用的诊断及素材分页查询。

mod impact;

use crate::{normalize_relative_path, path_key, CoreError, IndexedAsset, ProjectIndex};
use rwmod_schema::{cmp_en, Diagnostic};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DiagnosticQuery {
    pub severity: Option<String>,
    pub category: Option<String>,
    pub code: Option<String>,
    pub path: Option<String>,
    pub engine_fatal: Option<bool>,
    pub summary: bool,
    pub limit: Option<usize>,
    pub offset: usize,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct AssetQuery {
    pub prefix: Option<String>,
    pub query: Option<String>,
    pub visual: bool,
    pub duplicates: bool,
    pub limit: Option<usize>,
    pub offset: usize,
}

pub fn validate_page(limit: usize, offset: usize) -> Result<(), CoreError> {
    if !(1..=50).contains(&limit) || offset > i32::MAX as usize {
        return Err(CoreError::Message(
            "查询 limit 必须是 1..50 的整数，offset 必须是非负整数且不超过 2147483647".into(),
        ));
    }
    Ok(())
}

fn query_path(path: &str) -> Result<String, CoreError> {
    if path.split(['/', '\\']).any(|part| part == "..") {
        return Err(CoreError::Message("项目内路径不能包含 .. 片段".into()));
    }
    Ok(text_key(&normalize_relative_path(path)?))
}

fn severity_rank(sev: rwmod_schema::DiagnosticSeverity) -> u8 {
    match sev {
        rwmod_schema::DiagnosticSeverity::Error => 0,
        rwmod_schema::DiagnosticSeverity::Warning => 1,
        rwmod_schema::DiagnosticSeverity::Info => 2,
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
    let col = String::from_utf8_lossy(&prefix[line_start..])
        .chars()
        .count()
        + 1;
    (line, col)
}

fn diagnostic_groups(rows: Vec<&Diagnostic>, limit: usize, offset: usize) -> (usize, Vec<Value>) {
    let mut groups = HashMap::<_, Vec<&Diagnostic>>::new();
    for d in rows {
        groups.entry((d.severity, &d.code)).or_default().push(d);
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_by(|((sa, ca), a), ((sb, cb), b)| {
        severity_rank(*sa)
            .cmp(&severity_rank(*sb))
            .then_with(|| b.len().cmp(&a.len()))
            .then_with(|| cmp_en(ca, cb))
    });
    let total = groups.len();
    let mut items = Vec::new();
    for ((severity, code), rows) in groups.into_iter().skip(offset).take(limit) {
        let sources: HashSet<_> = rows
            .iter()
            .map(|d| (&d.path, d.range.map(|r| (r.start_byte, r.end_byte))))
            .collect();
        items.push(json!({
            "code": code, "severity": severity, "count": rows.len(), "sourceCount": sources.len(),
            "engineFatalCount": rows.iter().filter(|d| d.engine_fatal == Some(true)).count(),
        }));
    }
    (total, items)
}

pub fn query_diagnostics(idx: &ProjectIndex, q: DiagnosticQuery) -> Result<Value, CoreError> {
    let limit = q.limit.unwrap_or(10);
    let offset = q.offset;
    validate_page(limit, offset)?;
    let path = q.path.as_deref().map(query_path).transpose()?;
    let mut rows: Vec<_> = idx
        .diagnostics
        .iter()
        .filter(|d| {
            q.severity
                .as_ref()
                .is_none_or(|s| format!("{:?}", d.severity).eq_ignore_ascii_case(s))
                && q.category
                    .as_ref()
                    .is_none_or(|c| format!("{:?}", d.category).eq_ignore_ascii_case(c))
                && q.code.as_ref().is_none_or(|c| d.code == *c)
                && q.engine_fatal
                    .is_none_or(|fatal| d.engine_fatal.unwrap_or(false) == fatal)
                && path.as_ref().is_none_or(|p| {
                    d.path.as_deref().is_some_and(|s| path_key(s) == *p)
                        || d.details
                            .get("consumerPath")
                            .and_then(Value::as_str)
                            .is_some_and(|s| path_key(s) == *p)
                })
        })
        .collect();
    let (total, items) = if q.summary {
        diagnostic_groups(rows, limit, offset)
    } else {
        rows.sort_by(|a, b| {
            severity_rank(a.severity)
                .cmp(&severity_rank(b.severity))
                .then_with(|| {
                    cmp_en(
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
                .then_with(|| cmp_en(&a.code, &b.code))
                .then_with(|| cmp_en(&a.diagnostic_id, &b.diagnostic_id))
        });
        let total = rows.len();
        let sources: HashMap<_, _> = idx
            .config_files
            .iter()
            .map(|f| (&f.path, f.document.source.as_slice()))
            .collect();
        let mut items = Vec::new();
        for d in rows.into_iter().skip(offset).take(limit) {
            let mut value = serde_json::to_value(d)?;
            if let (Some(src), Some(r)) = (d.path.as_ref().and_then(|p| sources.get(p)), d.range) {
                let (line, col) = byte_offset_to_line_col(src, r.start_byte);
                value["line"] = json!(line);
                value["column"] = json!(col);
            }
            items.push(value);
        }
        (total, items)
    };
    Ok(page(total, offset, items))
}

fn duplicate_assets(
    idx: &ProjectIndex,
    matches: impl Fn(&IndexedAsset) -> bool,
    visual: bool,
    limit: usize,
    offset: usize,
) -> (usize, Vec<Value>) {
    let mut groups = HashMap::<_, Vec<&IndexedAsset>>::new();
    for asset in &idx.assets {
        groups.entry(&asset.content_hash).or_default().push(asset);
    }
    let mut groups: Vec<_> = groups
        .into_values()
        .filter(|files| files.len() > 1 && files.iter().any(|a| matches(a)))
        .map(|files| (files[0].size * (files.len() - 1), files))
        .collect();
    groups.sort_by(|(sa, a), (sb, b)| {
        sb.cmp(sa)
            .then_with(|| a[0].content_hash.cmp(&b[0].content_hash))
    });
    let total = groups.len();
    if offset >= total {
        return (total, vec![]);
    }
    let ids: HashMap<_, _> = idx
        .symbols
        .iter()
        .filter(|s| s.kind == "asset")
        .map(|s| (&s.path, &s.symbol_id))
        .collect();
    let mut uses = HashMap::new();
    for r in &idx.references {
        if r.kind == "assetUse" && !r.external && r.effective != Some(false) {
            for id in &r.resolved_symbol_ids {
                *uses.entry(id).or_insert(0usize) += 1;
            }
        }
    }
    let mut items = Vec::new();
    for (bytes, mut files) in groups.into_iter().skip(offset).take(limit) {
        files.sort_by(|a, b| cmp_en(&a.path, &b.path));
        let first = files[0];
        let mut paths = Vec::with_capacity(files.len());
        for f in files {
            let count = ids
                .get(&f.path)
                .and_then(|id| uses.get(id))
                .copied()
                .unwrap_or(0);
            paths.push(json!({"path": f.path, "referenceCount": count}));
        }
        let mut group = json!({
            "contentHash": first.content_hash, "size": first.size,
            "duplicateBytes": bytes, "files": paths,
        });
        if visual {
            group["visual"] = json!(first.visual);
        }
        items.push(group);
    }
    (total, items)
}

pub fn query_assets(idx: &ProjectIndex, q: AssetQuery) -> Result<Value, CoreError> {
    let limit = q.limit.unwrap_or(20);
    let offset = q.offset;
    validate_page(limit, offset)?;
    let prefix = q.prefix.as_deref().map(query_path).transpose()?;
    let search = q.query.as_deref().map(text_key);
    let matches = |a: &IndexedAsset| {
        prefix
            .as_ref()
            .is_none_or(|p| path_key(&a.path).starts_with(p))
            && search
                .as_ref()
                .is_none_or(|s| text_key(&a.path).contains(s))
    };
    let (total, items) = if q.duplicates {
        duplicate_assets(idx, matches, q.visual, limit, offset)
    } else {
        let rows: Vec<_> = idx.assets.iter().filter(|a| matches(a)).collect();
        let total = rows.len();
        let mut items = Vec::new();
        for asset in rows.into_iter().skip(offset).take(limit) {
            let mut value = serde_json::to_value(asset)?;
            if let Value::Object(fields) = &mut value {
                fields.remove("absolutePath");
                if !q.visual {
                    fields.remove("visual");
                } else if asset.visual.is_none() {
                    fields.insert("visual".into(), Value::Null);
                }
            }
            items.push(value);
        }
        (total, items)
    };
    Ok(page(total, offset, items))
}

fn text_key(s: &str) -> String {
    icu_normalizer::ComposingNormalizer::new_nfc()
        .normalize(s)
        .to_lowercase()
}

pub fn project_summary(i: &ProjectIndex) -> Value {
    fn counts<'a>(keys: impl Iterator<Item = &'a str>) -> BTreeMap<&'a str, usize> {
        let mut counts = BTreeMap::new();
        for key in keys {
            *counts.entry(key).or_default() += 1;
        }
        counts
    }
    let severity = i.diagnostics.iter().map(|d| match d.severity {
        rwmod_schema::DiagnosticSeverity::Error => "error",
        rwmod_schema::DiagnosticSeverity::Warning => "warning",
        rwmod_schema::DiagnosticSeverity::Info => "info",
    });
    json!({
        "projectId":i.config.project_id,"projectType":i.config.project_type,"projectHash":i.project_hash,"target":i.config.target,
        "configFileCount":i.config_files.len(),"assetCount":i.assets.len(),"symbolCount":i.symbols.len(),
        "referenceCount":i.references.len(),"diagnosticCount":i.diagnostics.len(),
        "engineFatalCount":i.diagnostics.iter().filter(|d|d.engine_fatal==Some(true)).count(),
        "symbolsByKind":counts(i.symbols.iter().map(|s|s.kind.as_str())),
        "referencesByKind":counts(i.references.iter().map(|r|r.kind.as_str())),
        "diagnosticsBySeverity":counts(severity),
    })
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReferenceQuery {
    pub symbol_id: Option<String>,
    pub direction: Option<String>,
    pub path: Option<String>,
    pub kind: Option<String>,
    pub target: Option<String>,
    pub include_external: bool,
    pub limit: Option<usize>,
    pub offset: usize,
}

#[derive(Default)]
pub struct ReferencePages {
    last: Option<(ReferenceQuery, Vec<usize>)>,
}

fn page(total: usize, offset: usize, items: Vec<Value>) -> Value {
    let count = items.len();
    let mut result = json!({"total":total,"count":count,"offset":offset,"hasMore":offset+count<total,"items":items});
    if offset + count < total {
        result["nextOffset"] = json!(offset + count);
    }
    result
}

impl ReferencePages {
    // 每个不可变快照只保留最近一次筛选的下标，翻页时不重复排序。
    pub fn query(&mut self, i: &ProjectIndex, mut q: ReferenceQuery) -> Result<Value, CoreError> {
        let limit = q.limit.take().unwrap_or(10);
        let offset = std::mem::take(&mut q.offset);
        validate_page(limit, offset)?;
        let direction = q.direction.as_deref().unwrap_or("both");
        if !matches!(direction, "both" | "incoming" | "outgoing") {
            return Err(CoreError::Message(
                "direction 必须是 incoming、outgoing 或 both".into(),
            ));
        }
        if !self.last.as_ref().is_some_and(|(key, _)| key == &q) {
            let target = q.target.as_deref().map(text_key);
            let path = q.path.as_deref().map(query_path).transpose()?;
            let mut rows: Vec<_> = i
                .references
                .iter()
                .enumerate()
                .filter(|(_, r)| {
                    (q.include_external || !r.external)
                        && q.kind.as_ref().is_none_or(|k| *k == r.kind)
                        && q.symbol_id.as_ref().is_none_or(|id| {
                            (direction != "incoming" && *id == r.source_symbol_id)
                                || (direction != "outgoing" && r.resolved_symbol_ids.contains(id))
                        })
                        && path.as_ref().is_none_or(|p| {
                            path_key(&r.path) == *p
                                || r.consumer_path
                                    .as_deref()
                                    .is_some_and(|s| path_key(s) == *p)
                        })
                        && target
                            .as_ref()
                            .is_none_or(|t| text_key(&r.target).contains(t))
                })
                .map(|(n, _)| n)
                .collect();
            rows.sort_by(|a, b| {
                i.references[*a]
                    .reference_id
                    .cmp(&i.references[*b].reference_id)
            });
            self.last = Some((q, rows));
        }
        let rows = &self.last.as_ref().unwrap().1;
        Ok(page(
            rows.len(),
            offset,
            rows.iter()
                .skip(offset)
                .take(limit)
                .map(|n| json!(i.references[*n]))
                .collect(),
        ))
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SymbolQuery {
    pub name: Option<String>,
    pub path: Option<String>,
    pub symbol_id: Option<String>,
    pub kind: Option<String>,
    pub limit: Option<usize>,
    pub offset: usize,
}

pub fn query_symbols(i: &ProjectIndex, q: SymbolQuery) -> Result<Value, CoreError> {
    let limit = q.limit.unwrap_or(10);
    validate_page(limit, q.offset)?;
    let name = q.name.as_deref().map(text_key);
    let path = q.path.as_deref().map(query_path).transpose()?;
    let mut rows: Vec<_> = i
        .symbols
        .iter()
        .filter(|s| {
            q.symbol_id.as_ref().is_none_or(|id| *id == s.symbol_id)
                && q.kind.as_ref().is_none_or(|k| *k == s.kind)
                && path.as_ref().is_none_or(|p| path_key(&s.path) == *p)
                && name.as_ref().is_none_or(|n| text_key(&s.name) == *n)
        })
        .collect();
    rows.sort_by(|a, b| a.symbol_id.cmp(&b.symbol_id));
    let selected: Vec<_> = rows.iter().skip(q.offset).take(limit).collect();
    let mut counts: HashMap<_, _> = selected
        .iter()
        .map(|s| (&s.symbol_id, (0usize, 0usize)))
        .collect();
    for r in &i.references {
        if let Some(pair) = counts.get_mut(&r.source_symbol_id) {
            pair.0 += 1;
        }
        for (n, id) in r.resolved_symbol_ids.iter().enumerate() {
            if let Some(pair) = counts.get_mut(id) {
                if !r.resolved_symbol_ids[..n].contains(id) {
                    pair.1 += 1;
                }
            }
        }
    }
    let items = selected
        .into_iter()
        .map(|s| {
            let mut v = json!(s);
            let (out, incoming) = counts[&s.symbol_id];
            v["outgoingReferenceCount"] = json!(out);
            v["incomingReferenceCount"] = json!(incoming);
            v
        })
        .collect();
    Ok(page(rows.len(), q.offset, items))
}

pub fn query_impact(index: &ProjectIndex, request: &Value) -> Result<Value, CoreError> {
    let mut input = request.clone();
    let fields = input.as_object_mut().ok_or_else(|| CoreError::Message("影响查询需要对象参数".into()))?;
    if fields.insert("op".into(), json!("impact")).is_some() {
        return Err(CoreError::Message("影响查询不接受 op".into()));
    }
    let mut result = query_batch(index, &json!([input]))?["results"][0].take();
    result.as_object_mut().unwrap().remove("op");
    result["projectHash"] = json!(index.project_hash);
    Ok(result)
}

pub fn query_batch(index: &ProjectIndex, requests: &Value) -> Result<Value, CoreError> {
    let list = requests
        .as_array()
        .filter(|v| (1..=32).contains(&v.len()))
        .ok_or_else(|| CoreError::Message("批量请求必须包含 1..32 项".into()))?;
    let view = crate::EffectiveIndex {
        config: &index.config,
        config_files: &index.config_files,
        references: &index.references,
    };
    let lookups = crate::EffectiveLookups::build(&view);
    let mut impacts = impact::collect(&view, &lookups, list)?.into_iter();
    let mut refs = ReferencePages::default();
    let mut results = Vec::with_capacity(list.len());
    for r in list {
        let op = r["op"].as_str().unwrap_or_default();
        if op == "impact" {
            let mut item = impacts.next().expect("每条影响查询都有对应结果");
            item["op"] = json!(op);
            results.push(item);
            continue;
        }
        let allowed: &[&str] = match op {
            "summary" => &[],
            "effective" => &["path", "section", "key", "limit", "offset"],
            "diagnostics" => &[
                "path",
                "severity",
                "category",
                "engineFatal",
                "code",
                "summary",
                "limit",
                "offset",
            ],
            "assets" => &[
                "pathPrefix",
                "query",
                "includeVisual",
                "duplicates",
                "limit",
                "offset",
            ],
            "references" => &[
                "symbolId",
                "target",
                "path",
                "kind",
                "direction",
                "includeExternal",
                "full",
                "limit",
                "offset",
            ],
            _ => return Err(CoreError::Message(format!("不支持的原生批量操作：{op}"))),
        };
        for (k, v) in r.as_object().unwrap() {
            if k == "op" {
                continue;
            }
            let valid = match k.as_str() {
                "limit" | "offset" => v.is_u64(),
                "summary" | "engineFatal" | "includeVisual" | "duplicates" | "includeExternal"
                | "full" => v.is_boolean(),
                "severity" => matches!(v.as_str(), Some("error" | "warning" | "info")),
                "category" => matches!(
                    v.as_str(),
                    Some(
                        "syntax"
                            | "type"
                            | "reference"
                            | "asset"
                            | "compatibility"
                            | "security"
                            | "probe"
                    )
                ),
                "kind" => matches!(
                    v.as_str(),
                    Some(
                        "fileInherits"
                            | "sectionInherits"
                            | "contains"
                            | "assetUse"
                            | "unitRef"
                            | "entityRef"
                            | "tagUse"
                            | "resourceUse"
                            | "memoryRead"
                            | "memoryWrite"
                    )
                ),
                _ => v.as_str().is_some_and(|s| {
                    !s.trim().is_empty()
                        && s.chars().count()
                            <= match k.as_str() {
                                "path" | "pathPrefix" => 4096,
                                "code" => 128,
                                _ => 512,
                            }
                }),
            };
            if !valid || !allowed.contains(&k.as_str()) {
                return Err(CoreError::Message(format!("{op} 参数无效：{k}")));
            }
        }
        let mut value = match op {
            "summary" => project_summary(index),
            "diagnostics" => query_diagnostics(index, serde_json::from_value(r.clone())?)?,
            "assets" => query_assets(
                index,
                AssetQuery {
                    prefix: r["pathPrefix"].as_str().map(str::to_owned),
                    visual: r["includeVisual"] == true,
                    limit: Some(r["limit"].as_u64().unwrap_or(10) as usize),
                    ..serde_json::from_value(r.clone())?
                },
            )?,
            "references" => {
                let mut result = refs.query(index, serde_json::from_value(r.clone())?)?;
                if r["full"] != true {
                    let mut files = indexmap::IndexMap::<String, Vec<Value>>::new();
                    let rows = result.as_object_mut().unwrap().remove("items").unwrap();
                    for row in rows.as_array().unwrap() {
                        let mut item = row.as_object().unwrap().clone();
                        item.retain(|k, _| {
                            matches!(
                                k.as_str(),
                                "kind"
                                    | "section"
                                    | "propertyKey"
                                    | "target"
                                    | "consumerPath"
                                    | "valueRange"
                                    | "indirect"
                            )
                        });
                        files
                            .entry(row["path"].as_str().unwrap().into())
                            .or_default()
                            .push(Value::Object(item));
                    }
                    result["files"] = Value::Array(
                        files
                            .into_iter()
                            .map(|(path, items)| json!({"path":path,"items":items}))
                            .collect(),
                    );
                }
                result
            }
            "effective" => {
                let (Some(path), Some(section)) = (r["path"].as_str(), r["section"].as_str())
                else {
                    return Err(CoreError::Message("effective 缺少 path 或 section".into()));
                };
                query_path(path)?;
                let limit = r["limit"].as_u64().unwrap_or(10) as usize;
                let offset = r["offset"].as_u64().unwrap_or_default() as usize;
                validate_page(limit, offset)?;
                let key = r["key"].as_str();
                let eff = crate::resolve_effective(&view, &lookups, path, Some(section))?;
                let rows: Vec<_> = eff
                    .properties
                    .iter()
                    .filter(|p| key.is_none_or(|k| k == p.key))
                    .collect();
                page(rows.len(),offset,rows.into_iter().skip(offset).take(limit).map(|p|json!({
                    "key":p.key,"value":p.value,"sourcePath":p.source_path,"sourceSection":p.source_section,"range":p.range
                })).collect())
            }
            _ => unreachable!(),
        };
        value["op"] = json!(op);
        results.push(value);
    }
    Ok(json!({"projectHash":index.project_hash,"results":results}))
}
