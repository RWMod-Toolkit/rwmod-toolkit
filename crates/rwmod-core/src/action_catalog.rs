//! 静态行动目录与定时检查分析（对应 TS `action-catalog.ts`）。

use crate::effective::{
    auto_trigger_interval_ticks, resolve_effective, EffectiveIndex, EffectiveLookups,
};
use crate::error::CoreError;
use crate::paths::{normalize_relative_path, path_key};
use crate::types::{EffectiveProperty, EffectiveSectionDef, ProjectIndex};
use regex::Regex;
use rwmod_schema::{cmp_en, make_stable_id, Diagnostic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUnitActionsQuery {
    pub path: Option<String>,
    pub unit_name: Option<String>,
    pub name: Option<String>,
    pub symbol_id: Option<String>,
    pub action: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticActionCondition {
    pub raw: Option<String>,
    pub evaluated: Option<bool>,
    pub is_logic_boolean: bool,
    pub literal: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUnitAction {
    pub action_id: String,
    pub stable_id: String,
    pub kind: String,
    pub hidden: bool,
    pub section: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub price: Option<String>,
    pub production_target: Option<String>,
    pub production_targets: Vec<String>,
    pub visible_condition: Option<String>,
    pub locked_condition: Option<String>,
    pub visibility: StaticActionCondition,
    pub lock: StaticActionCondition,
    pub source_path: String,
    pub source_paths: Vec<String>,
    pub inherited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<EffectiveProperty>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBuildableUnit {
    pub action_id: String,
    pub stable_id: String,
    pub target: String,
    pub target_raw: String,
    pub section: String,
    pub source_path: String,
    pub inherited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUnitHeader {
    pub name: String,
    pub path: String,
    pub symbol_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUnitActionsResult {
    pub project_id: String,
    pub project_hash: String,
    #[serde(rename = "static")]
    pub is_static: bool,
    pub evaluation: String,
    pub logic_boolean_evaluated: bool,
    pub unit: ProjectUnitHeader,
    pub actions: Vec<ProjectUnitAction>,
    pub buildable_units: Vec<ProjectBuildableUnit>,
    pub diagnostics: Vec<Diagnostic>,
    pub notes: Vec<String>,
}

const TITLE_KEYS: &[&str] = &["text", "displaytext", "displayname"];
const DESCRIPTION_KEYS: &[&str] = &["description", "displaydescription"];
const PRODUCTION_KEYS: &[&str] = &[
    "convertto",
    "spawnunits",
    "produceunits",
    "produceunit",
    "unittype",
];

fn bool_literal(v: &str) -> Option<bool> {
    match v.trim().to_ascii_lowercase().as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

fn make_condition(val: Option<&str>) -> StaticActionCondition {
    let literal = val.and_then(bool_literal);
    StaticActionCondition {
        raw: val.map(str::to_string),
        evaluated: None,
        is_logic_boolean: val.is_some() && literal.is_none(),
        literal,
    }
}

fn split_top_level(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut prev_bs = false;
    for (idx, ch) in value.char_indices() {
        if let Some(q) = quote {
            if ch == q && !prev_bs {
                quote = None;
            }
            prev_bs = ch == '\\' && !prev_bs;
            continue;
        }
        prev_bs = false;
        match ch {
            '\'' | '"' => quote = Some(ch),
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                let item = value[start..idx].trim();
                if !item.is_empty() {
                    result.push(item.to_string());
                }
                start = idx + 1;
            }
            _ => {}
        }
    }
    let last = value[start..].trim();
    if !last.is_empty() {
        result.push(last.to_string());
    }
    result
}

fn collect_source_paths(props: &[EffectiveProperty], fallback: &str) -> Vec<String> {
    let mut set = HashSet::new();
    set.insert(fallback.to_string());
    for p in props {
        set.insert(p.source_path.clone());
        for ov in &p.overridden {
            set.insert(ov.source_path.clone());
        }
    }
    let mut paths: Vec<String> = set.into_iter().collect();
    paths.sort_by(|a, b| cmp_en(a, b));
    paths
}

fn first_prop<'a>(
    map: &'a HashMap<String, &'a EffectiveProperty>,
    keys: &[&str],
) -> Option<&'a EffectiveProperty> {
    for &k in keys {
        if let Some(&p) = map.get(k) {
            return Some(p);
        }
    }
    None
}

fn preferred_prop<'a>(
    groups: &[&HashMap<String, &'a EffectiveProperty>],
    keys: &[&str],
    rank: &HashMap<String, usize>,
) -> Option<&'a EffectiveProperty> {
    let mut cands: Vec<&'a EffectiveProperty> = Vec::new();
    for g in groups {
        for &k in keys {
            if let Some(&p) = g.get(k) {
                cands.push(p);
            }
        }
    }
    cands.sort_by(|a, b| {
        let ra = rank.get(&path_key(&a.source_path)).copied().unwrap_or(0);
        let rb = rank.get(&path_key(&b.source_path)).copied().unwrap_or(0);
        rb.cmp(&ra)
            .then_with(|| a.range.start_byte.cmp(&b.range.start_byte))
    });
    cands.into_iter().next()
}

fn find_unit_path(
    index: &ProjectIndex,
    eff_idx: &EffectiveIndex<'_>,
    lookups: &EffectiveLookups,
    query: &ProjectUnitActionsQuery,
) -> Result<String, CoreError> {
    let name_sel = query.unit_name.as_deref().or(query.name.as_deref());
    let count = usize::from(query.path.is_some())
        + usize::from(name_sel.is_some())
        + usize::from(query.symbol_id.is_some());
    if count == 0 {
        return Err(CoreError::Message(
            "unit-actions 必须提供 path、unitName、name 或 symbolId".to_string(),
        ));
    }
    if count > 1 {
        return Err(CoreError::Message(
            "unit-actions 只能提供一个单位选择器".to_string(),
        ));
    }

    if let Some(p) = &query.path {
        let norm = normalize_relative_path(p)?;
        let pk = path_key(&norm);
        let found = index
            .config_files
            .iter()
            .find(|f| path_key(&f.path) == pk)
            .ok_or_else(|| CoreError::NotFound(format!("项目中不存在配置文件：{norm}")))?;
        return Ok(found.path.clone());
    }
    if let Some(sid) = &query.symbol_id {
        let sym = index
            .symbols
            .iter()
            .find(|s| s.symbol_id == *sid && s.kind == "unit")
            .ok_or_else(|| CoreError::NotFound(format!("项目中不存在单位符号：{sid}")))?;
        return Ok(sym.path.clone());
    }

    let req = name_sel.unwrap();
    let req_l = req.to_lowercase();
    let mut matches = Vec::new();
    for file in &index.config_files {
        let Ok(eff) = resolve_effective(eff_idx, lookups, &file.path, Some("core")) else {
            continue;
        };
        if !eff.loadable {
            continue;
        }
        let name = eff
            .properties
            .iter()
            .find(|p| p.key.eq_ignore_ascii_case("name"));
        let aliases: Vec<String> = eff
            .properties
            .iter()
            .find(|p| p.key.eq_ignore_ascii_case("altNames"))
            .map(|p| p.value.split(',').map(|s| s.trim().to_lowercase()).collect())
            .unwrap_or_default();
        if let Some(n) = name {
            if n.value.to_lowercase() == req_l || aliases.iter().any(|a| a == &req_l) {
                matches.push(file.path.clone());
            }
        }
    }
    match matches.len() {
        0 => Err(CoreError::NotFound(format!("找不到单位：{req}"))),
        1 => Ok(matches.into_iter().next().unwrap()),
        _ => Err(CoreError::Message(format!(
            "单位名称不唯一：{req}（{}）",
            matches.join("、")
        ))),
    }
}

fn unit_symbol_id(index: &ProjectIndex, path: &str, name: &str) -> Option<String> {
    let pk = path_key(path);
    index
        .symbols
        .iter()
        .find(|s| s.kind == "unit" && path_key(&s.path) == pk && s.name == name)
        .map(|s| s.symbol_id.clone())
}

pub fn query_project_unit_actions(
    index: &ProjectIndex,
    query: &ProjectUnitActionsQuery,
) -> Result<ProjectUnitActionsResult, CoreError> {
    let eff_idx = EffectiveIndex {
        config: &index.config,
        config_files: &index.config_files,
        references: &index.references,
    };
    let lookups = EffectiveLookups::build(&eff_idx);
    let unit_path = find_unit_path(index, &eff_idx, &lookups, query)?;
    let eff = resolve_effective(&eff_idx, &lookups, &unit_path, None)?;
    if !eff.loadable {
        return Err(CoreError::Message(format!(
            "配置入口未被原版加载：{unit_path}"
        )));
    }
    let core_name = eff
        .properties
        .iter()
        .find(|p| p.section.eq_ignore_ascii_case("core") && p.key.eq_ignore_ascii_case("name"))
        .filter(|p| !p.value.trim().is_empty())
        .ok_or_else(|| {
            CoreError::Message(format!(
                "配置文件不是可定位的单位：{unit_path} 缺少有效 [core] name"
            ))
        })?;

    let defs_exact: HashMap<&str, &EffectiveSectionDef> = eff
        .sections
        .iter()
        .map(|s| (s.name.as_str(), s))
        .collect();
    let defs_lower: HashMap<String, &EffectiveSectionDef> = eff
        .sections
        .iter()
        .map(|s| (s.name.to_lowercase(), s))
        .collect();

    let mut grouped: HashMap<&str, Vec<&EffectiveProperty>> = HashMap::new();
    for p in &eff.properties {
        grouped.entry(p.section.as_str()).or_default().push(p);
    }

    let mut action_sections: Vec<&str> = grouped
        .iter()
        .filter(|(sec, props)| {
            (sec.starts_with("action_") || sec.starts_with("hiddenAction_"))
                && props.iter().any(|p| !p.key.starts_with('@'))
        })
        .map(|(&sec, _)| sec)
        .collect();
    action_sections.sort_by(|a, b| cmp_en(a, b));

    let mut actions: Vec<ProjectUnitAction> = Vec::new();
    let unit_pk = path_key(&unit_path);

    for sec in action_sections {
        let props = &grouped[sec];
        let lower_sec = sec.to_lowercase();
        let (kind, hidden, prefix_len) = if lower_sec.starts_with("hiddenaction_") {
            ("hiddenAction", true, "hiddenaction_".len())
        } else {
            ("action", false, "action_".len())
        };
        let pmap: HashMap<String, &EffectiveProperty> =
            props.iter().map(|&p| (p.key.to_lowercase(), p)).collect();
        let title = first_prop(&pmap, TITLE_KEYS);
        let desc = first_prop(&pmap, DESCRIPTION_KEYS);
        let price = first_prop(&pmap, &["price"]);
        let visible = first_prop(&pmap, &["isvisible"]);
        let locked = first_prop(&pmap, &["islocked"]);
        let prod = first_prop(&pmap, PRODUCTION_KEYS);
        let fallback_path = defs_exact
            .get(sec)
            .map(|d| d.path.as_str())
            .unwrap_or(&unit_path);
        let evidence: Vec<EffectiveProperty> = props.iter().map(|&p| p.clone()).collect();
        let paths = collect_source_paths(&evidence, fallback_path);
        let primary_src = title
            .or(desc)
            .or(price)
            .or(visible)
            .or(locked)
            .or(prod)
            .map(|p| p.source_path.clone())
            .or_else(|| paths.first().cloned())
            .unwrap_or_else(|| fallback_path.to_string());
        let action_id = sec[prefix_len..].to_string();
        let stable_id = make_stable_id(
            "project-action",
            &json!({
                "projectId": index.config.project_id,
                "path": unit_path,
                "section": sec,
                "kind": kind,
            }),
        );
        let targets = prod
            .map(|p| split_top_level(&p.value))
            .unwrap_or_default();
        let inherited = paths.iter().any(|p| path_key(p) != unit_pk);
        actions.push(ProjectUnitAction {
            action_id,
            stable_id,
            kind: kind.to_string(),
            hidden,
            section: sec.to_string(),
            title: title.map(|p| p.value.clone()),
            description: desc.map(|p| p.value.clone()),
            price: price.map(|p| p.raw_value.clone()),
            production_target: prod.map(|p| p.value.clone()),
            production_targets: targets,
            visible_condition: visible.map(|p| p.value.clone()),
            locked_condition: locked.map(|p| p.value.clone()),
            visibility: make_condition(visible.map(|p| p.value.as_str())),
            lock: make_condition(locked.map(|p| p.value.as_str())),
            source_path: primary_src,
            source_paths: paths,
            inherited,
            evidence: Some(evidence),
        });
    }

    // canBuild 分组（支持 [canBuild_X] 与 [core] canBuild_N_key）
    static CORE_BUILD_RE: OnceLock<Regex> = OnceLock::new();
    let core_build_re = CORE_BUILD_RE
        .get_or_init(|| Regex::new(r"(?i)^canbuild_(\d+)(?:_(.+))?$").unwrap());
    struct BuildGrp<'a> {
        section_name: String,
        sec_props: HashMap<String, &'a EffectiveProperty>,
        core_props: HashMap<String, &'a EffectiveProperty>,
    }
    let mut build_map: HashMap<String, BuildGrp<'_>> = HashMap::new();
    for p in &eff.properties {
        let sl = p.section.to_lowercase();
        if let Some(suffix) = sl.strip_prefix("canbuild_") {
            if !suffix.is_empty() {
                let idx_key = p.section["canBuild_".len()..].to_string();
                let entry = build_map.entry(idx_key).or_insert_with(|| BuildGrp {
                    section_name: p.section.clone(),
                    sec_props: HashMap::new(),
                    core_props: HashMap::new(),
                });
                entry.section_name = p.section.clone();
                entry.sec_props.insert(p.key.to_lowercase(), p);
                continue;
            }
        }
        if sl == "core" {
            if let Some(cap) = core_build_re.captures(&p.key) {
                let idx_key = cap[1].to_string();
                let sub_key = cap.get(2).map(|m| m.as_str()).unwrap_or("");
                let entry = build_map.entry(idx_key.clone()).or_insert_with(|| BuildGrp {
                    section_name: format!("canBuild_{idx_key}"),
                    sec_props: HashMap::new(),
                    core_props: HashMap::new(),
                });
                entry.core_props.insert(sub_key.to_lowercase(), p);
            }
        }
    }

    let mut build_keys: Vec<String> = build_map.keys().cloned().collect();
    build_keys.sort_by(|a, b| match (a.parse::<i64>(), b.parse::<i64>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb).then_with(|| cmp_en(a, b)),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => cmp_en(a, b),
    });

    let rank: HashMap<String, usize> = eff
        .inheritance_order
        .iter()
        .enumerate()
        .map(|(i, p)| (path_key(p), i))
        .collect();
    let mut buildable_units: Vec<ProjectBuildableUnit> = Vec::new();
    for bkey in build_keys {
        let grp = &build_map[&bkey];
        let groups = [&grp.sec_props, &grp.core_props];
        let name_p = preferred_prop(&groups, &["name"], &rank);
        let text_p = preferred_prop(&groups, TITLE_KEYS, &rank);
        let desc_p = preferred_prop(&groups, DESCRIPTION_KEYS, &rank);
        let price_p = preferred_prop(&groups, &["price"], &rank);
        let vis_p = preferred_prop(&groups, &["isvisible"], &rank);
        let lock_p = preferred_prop(&groups, &["islocked"], &rank);
        let mut ev: Vec<EffectiveProperty> = grp
            .core_props
            .values()
            .chain(grp.sec_props.values())
            .map(|&p| p.clone())
            .collect();
        ev.sort_by(|a, b| {
            a.range
                .start_byte
                .cmp(&b.range.start_byte)
                .then_with(|| cmp_en(&a.key, &b.key))
        });
        let fallback_path = defs_lower
            .get(&grp.section_name.to_lowercase())
            .map(|d| d.path.as_str())
            .unwrap_or(&unit_path);
        let paths = collect_source_paths(&ev, fallback_path);
        let primary_src = name_p
            .or(text_p)
            .or(desc_p)
            .or(price_p)
            .or(vis_p)
            .or(lock_p)
            .map(|p| p.source_path.clone())
            .or_else(|| paths.first().cloned())
            .unwrap_or_else(|| fallback_path.to_string());
        let action_id = grp.section_name.clone();
        let stable_id = make_stable_id(
            "project-action",
            &json!({
                "projectId": index.config.project_id,
                "path": unit_path,
                "section": grp.section_name,
                "kind": "build",
            }),
        );
        let raw_target = name_p.map(|p| p.value.clone());
        let targets = raw_target
            .as_deref()
            .map(split_top_level)
            .unwrap_or_default();
        let inherited = paths.iter().any(|p| path_key(p) != unit_pk);
        for target in &targets {
            let b_sid = make_stable_id(
                "project-buildable-unit",
                &json!({
                    "projectId": index.config.project_id,
                    "path": unit_path,
                    "actionId": action_id,
                    "target": target,
                }),
            );
            buildable_units.push(ProjectBuildableUnit {
                action_id: action_id.clone(),
                stable_id: b_sid,
                target: target.clone(),
                target_raw: raw_target.clone().unwrap_or_default(),
                section: grp.section_name.clone(),
                source_path: primary_src.clone(),
                inherited,
            });
        }
        actions.push(ProjectUnitAction {
            action_id,
            stable_id,
            kind: "build".to_string(),
            hidden: false,
            section: grp.section_name.clone(),
            title: text_p.map(|p| p.value.clone()),
            description: desc_p.map(|p| p.value.clone()),
            price: price_p.map(|p| p.raw_value.clone()),
            production_target: raw_target,
            production_targets: targets,
            visible_condition: vis_p.map(|p| p.value.clone()),
            locked_condition: lock_p.map(|p| p.value.clone()),
            visibility: make_condition(vis_p.map(|p| p.value.as_str())),
            lock: make_condition(lock_p.map(|p| p.value.as_str())),
            source_path: primary_src,
            source_paths: paths,
            inherited,
            evidence: Some(ev),
        });
    }

    actions.sort_by(|a, b| cmp_en(&a.action_id, &b.action_id).then_with(|| cmp_en(&a.kind, &b.kind)));
    buildable_units
        .sort_by(|a, b| cmp_en(&a.target, &b.target).then_with(|| cmp_en(&a.action_id, &b.action_id)));

    let selected: Vec<ProjectUnitAction> = if let Some(sel) = &query.action {
        let matched: Vec<ProjectUnitAction> = actions
            .into_iter()
            .filter(|a| a.action_id == *sel || a.stable_id == *sel || a.section == *sel)
            .collect();
        if matched.len() != 1 {
            return Err(CoreError::Message(format!(
                "行动选择器匹配 {} 项：{sel}",
                matched.len()
            )));
        }
        matched
    } else {
        actions
            .into_iter()
            .map(|mut a| {
                a.evidence = None;
                a
            })
            .collect()
    };

    let cand_ids: HashSet<&str> = selected.iter().map(|a| a.action_id.as_str()).collect();
    let filtered_buildable: Vec<ProjectBuildableUnit> = buildable_units
        .into_iter()
        .filter(|b| cand_ids.contains(b.action_id.as_str()))
        .collect();

    Ok(ProjectUnitActionsResult {
        project_id: index.config.project_id.clone(),
        project_hash: index.project_hash.clone(),
        is_static: true,
        evaluation: "static".to_string(),
        logic_boolean_evaluated: false,
        unit: ProjectUnitHeader {
            name: core_name.value.clone(),
            path: unit_path.clone(),
            symbol_id: unit_symbol_id(index, &unit_path, &core_name.value),
        },
        actions: selected,
        buildable_units: filtered_buildable,
        diagnostics: eff.diagnostics,
        notes: vec![
            "这是基于源码、copyFrom 和目录 all-units.template 展开的静态目录。".to_string(),
            "可见性、锁定、价格和生产条件中的 LogicBoolean 未在静态阶段求值；请用 Simulator Session 验证运行时结果。".to_string(),
        ],
    })
}

fn time_ticks(val: &str) -> Option<f32> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(s?)$").unwrap());
    let cap = re.captures(val)?;
    let num: f32 = cap[1].parse().ok()?;
    let ticks = num * if &cap[2] == "s" { 60.0 } else { 1.0 };
    if ticks.is_finite() { Some(ticks) } else { None }
}

pub fn query_project_action_timing(
    index: &ProjectIndex,
    query: &ProjectUnitActionsQuery,
    paths: Option<&[String]>,
    limit: usize,
    offset: usize,
) -> Result<Value, CoreError> {
    let eff_idx = EffectiveIndex {
        config: &index.config,
        config_files: &index.config_files,
        references: &index.references,
    };
    let lookups = EffectiveLookups::build(&eff_idx);

    let single = query.path.is_some()
        || query.unit_name.is_some()
        || query.name.is_some()
        || query.symbol_id.is_some();
    if paths.is_some() && single {
        return Err(CoreError::Message(
            "批量单位路径不能和单个单位选择器同时使用".to_string(),
        ));
    }

    let mut unit_paths: Vec<String> = if let Some(ps) = paths {
        let mut out = Vec::new();
        for p in ps {
            out.push(find_unit_path(
                index,
                &eff_idx,
                &lookups,
                &ProjectUnitActionsQuery {
                    path: Some(p.clone()),
                    ..Default::default()
                },
            )?);
        }
        out
    } else if single {
        vec![find_unit_path(index, &eff_idx, &lookups, query)?]
    } else {
        index
            .symbols
            .iter()
            .filter(|s| s.kind == "unit" && s.metadata.get("loadable").and_then(Value::as_bool) == Some(true))
            .map(|s| s.path.clone())
            .collect()
    };
    unit_paths.sort_by(|a, b| cmp_en(a, b));
    unit_paths.dedup();

    let total = unit_paths.len();
    let page_paths: Vec<String> = unit_paths.into_iter().skip(offset).take(limit).collect();

    let mut sources: Vec<Value> = Vec::new();
    let mut source_ids: HashMap<String, usize> = HashMap::new();
    let mut add_source = |p: &EffectiveProperty| -> usize {
        let id_key = format!(
            "{}\0{}\0{}",
            p.source_path, p.range.start_byte, p.range.end_byte
        );
        if let Some(&existing) = source_ids.get(&id_key) {
            return existing;
        }
        let id = sources.len();
        sources.push(json!({
            "sourcePath": p.source_path,
            "sourceSection": p.source_section,
            "sourceKey": p.source_key,
            "range": p.range,
            "rawValue": p.raw_value,
        }));
        source_ids.insert(id_key, id);
        id
    };

    static LEGACY_ACTION_RE: OnceLock<Regex> = OnceLock::new();
    static TIME_GATE_RE: OnceLock<Regex> = OnceLock::new();
    static TEXT_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let legacy_re = LEGACY_ACTION_RE
        .get_or_init(|| Regex::new(r"^(action_(?:[0-9]|[1-4][0-9]|50))_(.+)$").unwrap());
    let time_gate_re = TIME_GATE_RE
        .get_or_init(|| Regex::new(r"(?i)\bself\.(customTimer|timeAlive|lastConverted|hasTakenDamage)\s*\(").unwrap());
    let text_key_re = TEXT_KEY_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:text|description|displayText|displayDescription)(?:_|$)").unwrap());
    const TIMING_KEYS: &[&str] = &[
        "autoTrigger",
        "autoTriggerCheckRate",
        "autoTriggerOnEvent",
        "requireConditional",
        "resetCustomTimer",
        "addActionCooldownTime",
        "addActionCooldownApplyToActions",
        "addAllActionCooldownsTime",
        "addAllActionCooldownsFor",
    ];

    let mut items: Vec<Value> = Vec::new();
    for path in &page_paths {
        let eff = resolve_effective(&eff_idx, &lookups, path, None)?;
        let core: HashMap<&str, &EffectiveProperty> = eff
            .properties
            .iter()
            .filter(|p| p.section == "core")
            .map(|p| (p.key.as_str(), p))
            .collect();
        let name = core
            .get("name")
            .map(|p| p.value.as_str())
            .filter(|_| eff.loadable)
            .ok_or_else(|| CoreError::Message(format!("配置入口未定义可加载单位：{path}")))?;

        let make_field = |prop: Option<&EffectiveProperty>, fallback: &str, add_src: &mut dyn FnMut(&EffectiveProperty) -> usize| -> Value {
            match prop.filter(|p| p.value != "IGNORE") {
                None => json!({ "value": fallback, "origin": "engineDefault", "source": Value::Null }),
                Some(p) => json!({ "value": p.value, "origin": "source", "source": add_src(p) }),
            }
        };

        let cooldown_val = core
            .get("autoTriggerCooldownTime")
            .filter(|p| p.value != "IGNORE")
            .map(|p| p.value.as_str())
            .unwrap_or("60");
        let cadence_val = core
            .get("autoTriggerCheckRate")
            .filter(|p| p.value != "IGNORE")
            .map(|p| p.value.as_str())
            .unwrap_or("everyFrame");
        let mem_rate_val = core
            .get("updateUnitMemoryRate")
            .filter(|p| p.value != "IGNORE")
            .map(|p| p.value.as_str())
            .unwrap_or("60");
        let cooldown_field = make_field(core.get("autoTriggerCooldownTime").copied(), "60", &mut add_source);
        let cadence_field = make_field(core.get("autoTriggerCheckRate").copied(), "everyFrame", &mut add_source);
        let mem_rate_field = make_field(core.get("updateUnitMemoryRate").copied(), "60", &mut add_source);
        let mem_update_src = core
            .get("updateUnitMemory")
            .copied()
            .filter(|p| p.value != "IGNORE")
            .map(|p| add_source(p));

        let mut groups: BTreeMap<String, BTreeMap<String, &EffectiveProperty>> = BTreeMap::new();
        for p in &eff.properties {
            if p.value == "IGNORE" {
                continue;
            }
            let (sec, key) = if p.section == "core" {
                if let Some(cap) = legacy_re.captures(&p.key) {
                    (format!("core/{}", &cap[1]), cap[2].to_string())
                } else {
                    continue;
                }
            } else {
                (p.section.clone(), p.key.clone())
            };
            if !(sec.starts_with("core/action_")
                || sec.starts_with("action_")
                || sec.starts_with("hiddenAction_"))
            {
                continue;
            }
            groups.entry(sec).or_default().insert(key, p);
        }

        let mut actions_out: Vec<Value> = Vec::new();
        for (sec, props) in &groups {
            let tail = sec.rsplit('/').next().unwrap_or(sec);
            let lower_tail = tail.to_lowercase();
            let (kind, prefix_len) = if lower_tail.starts_with("hiddenaction_") {
                ("hiddenAction", "hiddenaction_".len())
            } else if lower_tail.starts_with("action_") {
                ("action", "action_".len())
            } else {
                continue;
            };
            let action_id = &tail[prefix_len..];
            let stable_id = make_stable_id(
                "project-action",
                &json!({ "projectId": index.config.project_id, "path": path, "section": sec, "kind": kind }),
            );
            if let Some(sel) = &query.action {
                if sec != sel && stable_id != *sel && action_id != sel {
                    continue;
                }
            }
            let mut fields = serde_json::Map::new();
            for (k, &p) in props {
                if TIMING_KEYS.contains(&k.as_str()) {
                    fields.insert(k.clone(), make_field(Some(p), "", &mut add_source));
                }
            }
            let mut gates: Vec<Value> = Vec::new();
            for (k, &p) in props {
                if text_key_re.is_match(k) && !p.value.contains("%{") {
                    continue;
                }
                let mut timers: Vec<String> = Vec::new();
                for cap in time_gate_re.captures_iter(&p.value) {
                    let t = cap[1].to_string();
                    if !timers.contains(&t) {
                        timers.push(t);
                    }
                }
                if !timers.is_empty() {
                    gates.push(json!({
                        "key": k,
                        "timers": timers,
                        "value": p.value,
                        "source": add_source(p),
                    }));
                }
            }
            if fields.is_empty() && gates.is_empty() && query.action.is_none() {
                continue;
            }
            let own_rate = props.get("autoTriggerCheckRate").copied();
            let (check_obj, check_rate_str, scope) = match own_rate {
                Some(r) => (
                    make_field(Some(r), "everyFrame", &mut add_source),
                    r.value.as_str(),
                    "actionOverride",
                ),
                None => (cadence_field.clone(), cadence_val, "unitDefault"),
            };
            let cond = props.get("autoTrigger").copied();
            let mut check = check_obj;
            if let Some(m) = check.as_object_mut() {
                m.insert("scope".to_string(), json!(scope));
                m.insert(
                    "intervalTicks".to_string(),
                    json!(cond.and_then(|_| auto_trigger_interval_ticks(check_rate_str))),
                );
                m.insert(
                    "conditionLiteral".to_string(),
                    json!(cond.and_then(|c| bool_literal(&c.value))),
                );
            }
            actions_out.push(json!({
                "actionId": action_id,
                "stableId": stable_id,
                "section": sec,
                "check": check,
                "fields": fields,
                "gates": gates,
            }));
        }

        if let Some(sel) = &query.action {
            if (single || paths.is_some_and(|p| p.len() == 1)) && actions_out.len() != 1 {
                return Err(CoreError::Message(format!(
                    "行动选择器匹配 {} 项：{sel}",
                    actions_out.len()
                )));
            }
        }

        let mut cadence_def = cadence_field;
        if let Some(m) = cadence_def.as_object_mut() {
            m.insert(
                "intervalTicks".to_string(),
                json!(auto_trigger_interval_ticks(cadence_val)),
            );
        }
        let mut cooldown_def = cooldown_field;
        if let Some(m) = cooldown_def.as_object_mut() {
            m.insert("ticks".to_string(), json!(time_ticks(cooldown_val)));
            m.insert("scope".to_string(), json!("unitInstanceAfterTrigger"));
        }
        let mut mem_def = mem_rate_field;
        if let Some(m) = mem_def.as_object_mut() {
            m.insert("ticks".to_string(), json!(time_ticks(mem_rate_val)));
            m.insert("scope".to_string(), json!("unitInstanceMemoryUpdate"));
            m.insert("updateSource".to_string(), json!(mem_update_src));
        }

        items.push(json!({
            "path": path,
            "name": name,
            "symbolId": unit_symbol_id(index, path, name),
            "defaults": {
                "autoTriggerCheckRate": cadence_def,
                "autoTriggerCooldownTime": cooldown_def,
                "autoTriggerCooldownTime_allowDangerousHighCPU": make_field(
                    core.get("autoTriggerCooldownTime_allowDangerousHighCPU").copied(),
                    "false",
                    &mut add_source,
                ),
                "autoTriggerCheckWhileNotBuilt": make_field(
                    core.get("autoTriggerCheckWhileNotBuilt").copied(),
                    "false",
                    &mut add_source,
                ),
                "updateUnitMemoryRate": mem_def,
            },
            "actions": actions_out,
        }));
    }

    let count = items.len();
    Ok(json!({
        "projectId": index.config.project_id,
        "projectHash": index.project_hash,
        "static": true,
        "evaluation": "static",
        "logicBooleanEvaluated": false,
        "timing": {
            "total": total,
            "count": count,
            "offset": offset,
            "hasMore": offset + count < total,
            "items": items,
            "sources": sources,
        }
    }))
}
