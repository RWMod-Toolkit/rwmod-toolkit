//! 静态工程建议诊断（10 条 RWMod 常见隐患检查，完全不阻塞构建，标记为 `engineFatal: false`）。

use crate::diagnostics::{create_diagnostic, DiagnosticInput};
use crate::effective::auto_trigger_interval_ticks;
use crate::types::{
    EffectiveProperty, EffectiveResult, IndexedAsset, ProjectReference, ProjectSymbol,
};
use regex::Regex;
use rwmod_schema::{cmp_en, Diagnostic, DiagnosticCategory, DiagnosticSeverity};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

fn is_non_value(v: &str) -> bool {
    v.eq_ignore_ascii_case("IGNORE") || v.eq_ignore_ascii_case("NONE")
}

fn is_false_value(v: &str) -> bool {
    matches!(
        v.to_ascii_lowercase().as_str(),
        "false" | "0" | "ignore" | "none"
    )
}

fn is_active(prop: Option<&EffectiveProperty>) -> Option<&EffectiveProperty> {
    prop.filter(|p| !p.value.is_empty() && !is_non_value(&p.value))
}

fn parse_number(prop: Option<&EffectiveProperty>, fallback: Option<f64>) -> Option<f64> {
    let Some(p) = is_active(prop) else {
        return fallback;
    };
    let trimmed = p.value.trim();
    if trimmed.is_empty() {
        return fallback;
    }
    trimmed.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn action_name(section: &str) -> Option<String> {
    section
        .strip_prefix("hiddenAction_")
        .or_else(|| section.strip_prefix("action_"))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
}

fn location_json(prop: &EffectiveProperty) -> Value {
    json!({
        "section": prop.section,
        "key": prop.key,
        "path": prop.source_path,
        "sourceSection": prop.source_section,
        "sourceKey": prop.source_key,
        "range": prop.range,
    })
}

fn split_top_level_assignments(value: &str) -> Vec<String> {
    let mut out = Vec::new();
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
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            ',' | '|' if depth == 0 => {
                let part = value[start..idx].trim();
                if !part.is_empty() {
                    out.push(part.to_string());
                }
                start = idx + ch.len_utf8();
            }
            _ => {}
        }
    }
    let tail = value[start..].trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

fn resource_rows(value: &str) -> Vec<(String, String)> {
    static ROW_RE: OnceLock<Regex> = OnceLock::new();
    static NUM_RE: OnceLock<Regex> = OnceLock::new();
    let row_re = ROW_RE.get_or_init(|| Regex::new(r"^\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*[:=]\s*(.+)$").unwrap());
    let num_re = NUM_RE.get_or_init(|| Regex::new(r"^\s*[+-]?\d+\s*$").unwrap());
    let mut out = Vec::new();
    for row in split_top_level_assignments(value) {
        if let Some(cap) = row_re.captures(&row) {
            out.push((cap[1].to_string(), cap[2].trim().to_string()));
        } else if num_re.is_match(&row) {
            out.push(("credits".to_string(), row.trim().to_string()));
        }
    }
    out
}

fn tags_in(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty() && t != "none" && !t.contains("${"))
        .collect()
}

fn is_static_resource_key(key: &str) -> bool {
    matches!(
        key,
        "price"
            | "streamingCost"
            | "reclaimPrice"
            | "addResources"
            | "addResourcesScaledByAIHandicaps"
            | "generation_resources"
            | "borrowResourcesWhileAlive"
            | "takeResources"
    )
}

fn is_resource_write_key(key: &str) -> bool {
    matches!(
        key,
        "setResourcesWithLogic"
            | "addResourcesWithLogic"
            | "addResources"
            | "addResourcesScaledByAIHandicaps"
            | "generation_resources"
    )
}

fn is_flag_key(name: &str) -> bool {
    matches!(name, "hasFlag" | "hasMissingFlag" | "setFlag" | "unsetFlag")
}

fn is_builtin_resource(name: &str) -> bool {
    matches!(name, "credits" | "energy" | "hp" | "shield" | "ammo")
}

pub fn collect_static_advice(
    project_id: &str,
    entries: &[&EffectiveResult],
    assets: &[IndexedAsset],
    symbols: &[ProjectSymbol],
    references: &[ProjectReference],
) -> Vec<Diagnostic> {
    static TEXT_KEY_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_CHECK_RE: OnceLock<Regex> = OnceLock::new();
    static QUEUED_FIN_RE: OnceLock<Regex> = OnceLock::new();
    static CREATED_RE: OnceLock<Regex> = OnceLock::new();
    static CUSTOM_TIMER_RE: OnceLock<Regex> = OnceLock::new();
    static CAN_BUILD_KEY_RE: OnceLock<Regex> = OnceLock::new();

    let text_key_re = TEXT_KEY_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:text|description|displayText|displayDescription)(?:_|$)").unwrap());
    let tag_check_re = TAG_CHECK_RE.get_or_init(|| {
        Regex::new(r#"(?i)\bself\.(tags|(?:has)?globalTeamTags)\s*\([^)]*?\bincludes\s*=\s*(?:'([^']+)'|"([^"]+)")"#).unwrap()
    });
    let queued_fin_re =
        QUEUED_FIN_RE.get_or_init(|| Regex::new(r"(?i)(?:^|,)\s*queuedUnitFinished\b").unwrap());
    let created_re =
        CREATED_RE.get_or_init(|| Regex::new(r"(?i)(?:^|,)\s*created\s*(?:,|$)").unwrap());
    let custom_timer_re =
        CUSTOM_TIMER_RE.get_or_init(|| Regex::new(r"(?i)\bself\.customTimer\s*\(").unwrap());
    let can_build_key_re =
        CAN_BUILD_KEY_RE.get_or_init(|| Regex::new(r"^canBuild_\d+_name$").unwrap());

    let mut diagnostics = Vec::new();
    let mut report = |code: &str,
                      message: String,
                      consumer_path: &str,
                      prop: &EffectiveProperty,
                      extra: BTreeMap<String, Value>,
                      severity: DiagnosticSeverity| {
        let mut details = BTreeMap::new();
        details.insert("consumerPath".to_string(), json!(consumer_path));
        details.insert("section".to_string(), json!(prop.section));
        details.insert("key".to_string(), json!(prop.key));
        details.insert("sourceSection".to_string(), json!(prop.source_section));
        details.insert("sourceKey".to_string(), json!(prop.source_key));
        for (k, v) in extra {
            details.insert(k, v);
        }
        let mut inp = DiagnosticInput::new(
            project_id,
            code,
            DiagnosticCategory::Compatibility,
            severity,
            message,
        );
        inp.path = Some(prop.source_path.clone());
        inp.range = Some(prop.range);
        inp.engine_fatal = false;
        inp.details = details;
        diagnostics.push(create_diagnostic(inp));
    };

    let symbols_by_id: HashMap<&str, &ProjectSymbol> =
        symbols.iter().map(|s| (s.symbol_id.as_str(), s)).collect();
    let resource_defs: HashMap<(&str, &str), &ProjectSymbol> = symbols
        .iter()
        .filter(|s| s.kind == "resource")
        .filter_map(|s| s.section.as_deref().map(|sec| ((s.path.as_str(), sec), s)))
        .collect();
    let images: HashMap<&str, &crate::AssetVisualMetadata> = assets
        .iter()
        .filter_map(|a| a.visual.as_ref().map(|v| (a.path.as_str(), v)))
        .collect();

    let mut refs_by_entry: HashMap<&str, Vec<&ProjectReference>> = HashMap::new();
    let mut used_resources: HashSet<&str> = HashSet::new();
    for r in references {
        if r.effective == Some(false) {
            continue;
        }
        let Some(cp) = r.consumer_path.as_deref() else {
            continue;
        };
        if r.target_kind.as_deref() == Some("resource") {
            for id in &r.resolved_symbol_ids {
                used_resources.insert(id.as_str());
            }
        }
        if r.target_kind.as_deref() == Some("resource")
            || r.target_kind.as_deref() == Some("action")
            || r.kind == "assetUse"
        {
            refs_by_entry.entry(cp).or_default().push(r);
        }
    }

    let mut unit_tags: HashMap<&str, HashSet<String>> = HashMap::new();
    let mut team_tags: HashSet<String> = HashSet::new();
    for unit in entries {
        let mut local = HashSet::new();
        for p in &unit.properties {
            if (p.section == "core" && p.key == "tags")
                || (action_name(&p.section).is_some() && p.key == "temporarilyAddTags")
            {
                for t in tags_in(&p.value) {
                    local.insert(t);
                }
            }
            if action_name(&p.section).is_some() && p.key == "addGlobalTeamTags" {
                for t in tags_in(&p.value) {
                    team_tags.insert(t);
                }
            }
        }
        unit_tags.insert(unit.path.as_str(), local);
    }

    struct DenseGroup<'a> {
        consumer_path: &'a str,
        prop: &'a EffectiveProperty,
        consumers: HashSet<&'a str>,
        cadence: HashSet<u32>,
        unit_condition_count: usize,
    }
    struct MissingTagGroup<'a> {
        consumer_path: &'a str,
        prop: &'a EffectiveProperty,
        team: bool,
        tag: String,
        consumers: HashSet<&'a str>,
        inherited: bool,
    }

    let mut dense: BTreeMap<String, DenseGroup<'_>> = BTreeMap::new();
    let mut missing_tag_sites: BTreeMap<String, MissingTagGroup<'_>> = BTreeMap::new();
    let mut template_tag_has_producer: HashSet<String> = HashSet::new();
    let mut resource_writers: BTreeMap<String, BTreeMap<String, (&str, &EffectiveProperty)>> =
        BTreeMap::new();
    let mut reported_unused: HashSet<&str> = HashSet::new();

    for unit in entries {
        let consumer_path = unit.path.as_str();
        let prop_map: HashMap<(&str, &str), &EffectiveProperty> = unit
            .properties
            .iter()
            .map(|p| ((p.section.as_str(), p.key.as_str()), p))
            .collect();
        let get = |sec: &str, key: &str| prop_map.get(&(sec, key)).copied();
        let local_refs = refs_by_entry.get(consumer_path).map(Vec::as_slice).unwrap_or(&[]);

        let mut attachment_positions: HashMap<String, &EffectiveProperty> = HashMap::new();
        let mut resource_assignments: HashMap<*const EffectiveProperty, HashSet<String>> =
            HashMap::new();
        let mut action_conditions: Vec<(&EffectiveProperty, u32)> = Vec::new();

        let queue_sources = unit.properties.iter().any(|c| {
            is_active(Some(c)).is_some()
                && ((c.section.starts_with("canBuild_") && c.key == "name")
                    || (c.section == "core" && can_build_key_re.is_match(&c.key))
                    || c.key == "guiBuildUnit")
        });
        let live_actions: HashMap<String, &str> = unit
            .sections
            .iter()
            .filter_map(|s| action_name(&s.name).map(|n| (n, s.name.as_str())))
            .collect();

        for prop in &unit.properties {
            if is_active(Some(prop)).is_none()
                || prop.key.starts_with('@')
                || prop.section.starts_with("comment_")
                || prop.section.starts_with("template_")
            {
                continue;
            }
            let key = prop.key.as_str();
            let val = prop.value.as_str();
            let sec = prop.section.as_str();

            if key == "autoTrigger" && action_name(sec).is_some() && !is_false_value(val) {
                let rate = is_active(get(sec, "autoTriggerCheckRate"))
                    .or_else(|| is_active(get("core", "autoTriggerCheckRate")))
                    .map(|p| p.value.as_str())
                    .unwrap_or("everyFrame");
                if let Some(cadence) = auto_trigger_interval_ticks(rate) {
                    if cadence <= 4 {
                        action_conditions.push((prop, cadence));
                    }
                }
            }

            if !(text_key_re.is_match(key) && !val.contains("%{"))
                && (val.contains("self.tags")
                    || val.contains("self.globalTeamTags")
                    || val.contains("self.hasGlobalTeamTags")
                    || val.to_ascii_lowercase().contains("self.tags")
                    || val.to_ascii_lowercase().contains("globalteamtags"))
            {
                for cap in tag_check_re.captures_iter(val) {
                    let is_team = !cap[1].eq_ignore_ascii_case("tags");
                    let raw_tags = cap.get(2).or_else(|| cap.get(3)).map(|m| m.as_str()).unwrap_or("");
                    let inherited = prop.source_path != consumer_path;
                    for tag in tags_in(raw_tags) {
                        let id = format!(
                            "{}\0{}\0{sec}\0{is_team}\0{tag}",
                            prop.source_path, prop.range.start_byte
                        );
                        let has_prod = if is_team {
                            team_tags.contains(&tag)
                        } else {
                            unit_tags.get(consumer_path).is_some_and(|s| s.contains(&tag))
                        };
                        if has_prod {
                            if !is_team && inherited {
                                template_tag_has_producer.insert(id);
                            }
                            continue;
                        }
                        let g = missing_tag_sites.entry(id).or_insert_with(|| MissingTagGroup {
                            consumer_path,
                            prop,
                            team: is_team,
                            tag: tag.clone(),
                            consumers: HashSet::new(),
                            inherited,
                        });
                        g.consumers.insert(consumer_path);
                        if inherited {
                            g.inherited = true;
                        }
                    }
                }
            }

            if is_static_resource_key(key)
                || key == "setResourcesWithLogic"
                || key == "addResourcesWithLogic"
            {
                let mode = if key == "setResourcesWithLogic" {
                    "sequentialSet"
                } else if key == "addResourcesWithLogic" {
                    "sequentialAdd"
                } else {
                    "lastWins"
                };
                let mut repeated: BTreeMap<String, Vec<String>> = BTreeMap::new();
                for (rname, rval) in resource_rows(val) {
                    if is_flag_key(&rname) {
                        continue;
                    }
                    let norm = if is_builtin_resource(&rname) {
                        rname
                    } else {
                        rname.to_lowercase()
                    };
                    repeated.entry(norm).or_default().push(rval);
                }
                if is_resource_write_key(key) {
                    resource_assignments.insert(
                        prop as *const EffectiveProperty,
                        repeated.keys().cloned().collect(),
                    );
                }
                for (res_name, vals) in repeated {
                    if vals.len() < 2 {
                        continue;
                    }
                    let rule_zh = match mode {
                        "lastWins" => "末项覆盖前项",
                        "sequentialSet" => "逐项求值并覆盖，后项可读到前项结果",
                        _ => "逐项求值并累加",
                    };
                    let mut extra = BTreeMap::new();
                    extra.insert("resource".to_string(), json!(res_name));
                    extra.insert("values".to_string(), json!(vals));
                    extra.insert("rule".to_string(), json!(mode));
                    if mode == "lastWins" {
                        if let Some(last) = vals.last() {
                            extra.insert("effectiveValue".to_string(), json!(last));
                        }
                    }
                    report(
                        "RWMOD_DUPLICATE_RESOURCE_ENTRY",
                        format!("列表中的资源「{res_name}」重复，原版{rule_zh}。"),
                        consumer_path,
                        prop,
                        extra,
                        DiagnosticSeverity::Info,
                    );
                }
            }

            if key == "x" && sec.starts_with("attachment_") {
                let y_prop = get(sec, "y");
                let h_prop = get(sec, "height");
                if let (Some(x), Some(y), Some(h)) = (
                    parse_number(Some(prop), None),
                    parse_number(y_prop, None),
                    parse_number(h_prop, Some(0.0)),
                ) {
                    let (xf, yf, hf) = (x as f32, y as f32, h as f32);
                    let pos_key = format!("{xf},{yf},{hf}");
                    if let Some(&prior) = attachment_positions.get(&pos_key) {
                        let coords: Vec<Value> = [Some(prop), y_prop, h_prop]
                            .into_iter()
                            .flatten()
                            .map(location_json)
                            .collect();
                        let mut extra = BTreeMap::new();
                        extra.insert("position".to_string(), json!([xf, yf, hf]));
                        extra.insert("other".to_string(), location_json(prior));
                        extra.insert("coordinates".to_string(), json!(coords));
                        report(
                            "RWMOD_ATTACHMENT_POSITION_DUPLICATE",
                            format!("附件节 {} 与 {sec} 使用相同位置。", prior.section),
                            consumer_path,
                            prop,
                            extra,
                            DiagnosticSeverity::Info,
                        );
                    } else {
                        attachment_positions.insert(pos_key, prop);
                    }
                }
            }

            if key == "autoTriggerOnEvent" && queued_fin_re.is_match(val) && !queue_sources {
                let mut extra = BTreeMap::new();
                extra.insert(
                    "scanScope".to_string(),
                    json!("本消费单位的有效 canBuild、guiBuildUnit；外部 builtFrom、继承自其他模组和运行态队列需另查"),
                );
                report(
                    "RWMOD_QUEUE_COMPLETION_SOURCE_UNSEEN",
                    "本单位监听 queuedUnitFinished，但有效配置未找到声明的造兵来源。".to_string(),
                    consumer_path,
                    prop,
                    extra,
                    DiagnosticSeverity::Info,
                );
            }
        }

        let cond_count = action_conditions.len();
        for (prop, cadence) in action_conditions {
            let id = format!("{}\0{}", prop.source_path, prop.range.start_byte);
            let g = dense.entry(id).or_insert_with(|| DenseGroup {
                consumer_path,
                prop,
                consumers: HashSet::new(),
                cadence: HashSet::new(),
                unit_condition_count: 0,
            });
            g.consumers.insert(consumer_path);
            g.cadence.insert(cadence);
            g.unit_condition_count = g.unit_condition_count.max(cond_count);
        }

        // customTimer 初始化可达检查
        let mut initializers: HashSet<String> = HashSet::new();
        let mut reset_actions: HashSet<String> = HashSet::new();
        for (name, sec) in &live_actions {
            if let Some(req) = get(sec, "requireConditional") {
                if !matches!(req.value.to_ascii_lowercase().as_str(), "true" | "1" | "ignore") {
                    continue;
                }
            }
            if let Some(ev) = get(sec, "autoTriggerOnEvent") {
                if created_re.is_match(&ev.value) {
                    initializers.insert(name.clone());
                }
            }
            if let Some(rst) = get(sec, "resetCustomTimer") {
                if matches!(rst.value.to_ascii_lowercase().as_str(), "true" | "1") {
                    reset_actions.insert(name.clone());
                }
            }
        }
        let mut init_edges: HashMap<String, Vec<String>> = HashMap::new();
        for r in local_refs {
            if r.property_key.as_deref() != Some("alsoTriggerAction")
                || r.resolved_symbol_ids.len() != 1
            {
                continue;
            }
            let Some(sec) = r.section.as_deref() else { continue };
            let Some(from) = action_name(sec) else { continue };
            if let Some(cond) = is_active(get(sec, "alsoTriggerOrQueueActionConditional")) {
                if !matches!(cond.value.to_ascii_lowercase().as_str(), "true" | "1") {
                    continue;
                }
            }
            if is_active(get(sec, "alsoTriggerOrQueueActionWithTarget")).is_some() {
                continue;
            }
            init_edges
                .entry(from)
                .or_default()
                .push(r.target.to_lowercase());
        }
        let mut queue: Vec<String> = initializers.iter().cloned().collect();
        let mut qi = 0;
        while qi < queue.len() {
            let cur = queue[qi].clone();
            qi += 1;
            if let Some(targets) = init_edges.get(&cur) {
                for target in targets {
                    if initializers.contains(target) {
                        continue;
                    }
                    let Some(&tsec) = live_actions.get(target) else {
                        continue;
                    };
                    if let Some(cond) = get(tsec, "requireConditional") {
                        if !matches!(cond.value.to_ascii_lowercase().as_str(), "true" | "1" | "ignore") {
                            continue;
                        }
                    }
                    initializers.insert(target.clone());
                    queue.push(target.clone());
                }
            }
        }
        if !reset_actions.iter().any(|n| initializers.contains(n)) {
            let mut others: Vec<&String> = reset_actions.iter().collect();
            others.sort();
            for prop in &unit.properties {
                if custom_timer_re.is_match(&prop.value) {
                    let mut extra = BTreeMap::new();
                    extra.insert(
                        "scanScope".to_string(),
                        json!("本消费单位的 created、resetCustomTimer:true 与无条件 alsoTriggerAction"),
                    );
                    extra.insert("otherResetActions".to_string(), json!(others));
                    report(
                        "RWMOD_CUSTOM_TIMER_INIT_UNSEEN",
                        "当前有效行动未发现创建后无条件重置自定义计时器的路径。".to_string(),
                        consumer_path,
                        prop,
                        extra,
                        DiagnosticSeverity::Info,
                    );
                }
            }
        }

        for r in local_refs {
            let (Some(sec), Some(pkey)) = (r.section.as_deref(), r.property_key.as_deref()) else {
                continue;
            };
            let Some(prop) = get(sec, pkey) else { continue };

            // Effect 帧索引越界检查
            if r.kind == "assetUse"
                && sec.starts_with("effect_")
                && pkey == "image"
                && r.resolved_symbol_ids.len() == 1
            {
                if let Some(asset_path) = symbols_by_id
                    .get(r.resolved_symbol_ids[0].as_str())
                    .map(|s| s.path.as_str())
                {
                    if let Some(dims) = images.get(asset_path) {
                        let total_f = parse_number(get(sec, "total_frames"), Some(1.0));
                        if let Some(tf) = total_f {
                            if tf.fract() == 0.0 && tf >= 1.0 {
                                let total = tf as u32;
                                let fw_f = parse_number(
                                    get(sec, "frame_width"),
                                    Some((dims.width / total) as f64),
                                );
                                let fh_f =
                                    parse_number(get(sec, "frame_height"), Some(dims.height as f64));
                                if let (Some(fw), Some(fh)) = (fw_f, fh_f) {
                                    if fw.fract() == 0.0
                                        && fh.fract() == 0.0
                                        && fw > 0.0
                                        && fh > 0.0
                                        && !(total == 1 && (fw as u32) >= dims.width)
                                    {
                                        let (w_u, h_u) = (fw as u32, fh as u32);
                                        let capacity = (dims.width / w_u) * (dims.height / h_u);
                                        for &(k, base_k, rand_k) in &[
                                            ("animateFrameEnd", "animateFrameEnd", ""),
                                            ("animateFrameStart", "animateFrameStart", ""),
                                            (
                                                "animateFrameStartRandomAdd",
                                                "animateFrameStart",
                                                "animateFrameStartRandomAdd",
                                            ),
                                            ("frameIndex", "frameIndex", ""),
                                            ("frameIndexRandom", "frameIndex", "frameIndexRandom"),
                                        ] {
                                            let Some(anchor) = is_active(get(sec, k)) else {
                                                continue;
                                            };
                                            let Some(base) = parse_number(get(sec, base_k), Some(0.0)) else {
                                                continue;
                                            };
                                            let Some(rand) = (if rand_k.is_empty() {
                                                Some(0.0)
                                            } else {
                                                parse_number(get(sec, rand_k), Some(0.0))
                                            }) else {
                                                continue;
                                            };
                                            if base.fract() != 0.0 || rand.fract() != 0.0 || rand < 0.0
                                            {
                                                continue;
                                            }
                                            let idx = (base + rand) as i64;
                                            let cap_i = capacity as i64;
                                            let ok = if rand_k.is_empty() {
                                                idx >= 0 && idx < cap_i
                                            } else {
                                                rand == 0.0 || idx < cap_i || (base as i64) >= cap_i
                                            };
                                            if ok {
                                                continue;
                                            }
                                            let bounds = if capacity > 0 {
                                                format!("索引范围 0…{}", capacity - 1)
                                            } else {
                                                "无可用完整帧".to_string()
                                            };
                                            let mut extra = BTreeMap::new();
                                            extra.insert("image".to_string(), json!(asset_path));
                                            extra.insert("imageSource".to_string(), location_json(prop));
                                            extra.insert("imageSize".to_string(), json!([dims.width, dims.height]));
                                            extra.insert("frameSize".to_string(), json!([w_u, h_u]));
                                            extra.insert("capacity".to_string(), json!(capacity));
                                            extra.insert("index".to_string(), json!(idx));
                                            extra.insert("totalFrames".to_string(), json!(total));
                                            extra.insert("scanScope".to_string(), json!("原版自定义图集静态寻址"));
                                            report(
                                                "RWMOD_EFFECT_FRAME_OUT_OF_BOUNDS",
                                                format!("Effect 帧索引 {idx} 超出自定义图集（{bounds}）。"),
                                                consumer_path,
                                                anchor,
                                                extra,
                                                DiagnosticSeverity::Warning,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // alsoQueueAction 目标条件固定 false
            if r.target_kind.as_deref() == Some("action")
                && pkey == "alsoQueueAction"
                && r.resolved_symbol_ids.len() == 1
            {
                if let Some(target_sec) = symbols_by_id
                    .get(r.resolved_symbol_ids[0].as_str())
                    .and_then(|s| s.section.as_deref())
                {
                    if let Some(cond) = get(target_sec, "requireConditional") {
                        if matches!(cond.value.to_ascii_lowercase().as_str(), "false" | "0") {
                            let mut extra = BTreeMap::new();
                            extra.insert("target".to_string(), json!(r.target));
                            extra.insert("completionCondition".to_string(), location_json(cond));
                            extra.insert(
                                "scanScope".to_string(),
                                json!("有效 alsoQueueAction 与目标 requireConditional"),
                            );
                            report(
                                "RWMOD_QUEUE_COMPLETION_BLOCKED",
                                format!("排队行动「{}」的执行条件固定为 false，建议核对队列完成时的副作用。", r.target),
                                consumer_path,
                                prop,
                                extra,
                                DiagnosticSeverity::Info,
                            );
                        }
                    }
                }
            }

            // 全局资源多写者跟踪
            if r.target_kind.as_deref() == Some("resource")
                && resource_assignments
                    .get(&(prop as *const EffectiveProperty))
                    .is_some_and(|set| set.contains(&r.target.to_lowercase()))
            {
                for id in &r.resolved_symbol_ids {
                    let is_global = symbols_by_id
                        .get(id.as_str())
                        .and_then(|s| s.section.as_deref())
                        .is_some_and(|sec| sec.starts_with("global_resource_"));
                    if !is_global {
                        continue;
                    }
                    let tkey = r.target.to_lowercase();
                    let wkey = format!("{consumer_path}\0{}\0{}", prop.section, prop.key);
                    resource_writers
                        .entry(tkey)
                        .or_default()
                        .insert(wkey, (consumer_path, prop));
                }
            }
        }

        // 未被引用资源提示
        for sec in &unit.sections {
            let res_name = sec
                .name
                .strip_prefix("global_resource_")
                .or_else(|| sec.name.strip_prefix("resource_"));
            let Some(res_name) = res_name.filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(def) = resource_defs.get(&(sec.path.as_str(), sec.name.as_str())) else {
                continue;
            };
            if used_resources.contains(def.symbol_id.as_str())
                || reported_unused.contains(def.symbol_id.as_str())
            {
                continue;
            }
            let Some(anchor) = unit
                .properties
                .iter()
                .find(|p| p.section == sec.name && !p.key.starts_with('@'))
            else {
                continue;
            };
            reported_unused.insert(def.symbol_id.as_str());
            let mut extra = BTreeMap::new();
            extra.insert("resource".to_string(), json!(res_name));
            extra.insert(
                "scanScope".to_string(),
                json!("本项目已索引的资源列表、静态绑定与 self.resource；动态和外部引用需另查"),
            );
            report(
                "RWMOD_RESOURCE_USE_UNSEEN",
                format!("有效配置中未发现资源「{res_name}」的引用，可复核后清理。"),
                consumer_path,
                anchor,
                extra,
                DiagnosticSeverity::Info,
            );
        }
    }

    const MAX_CONSUMER_SAMPLE: usize = 10;
    const MAX_WRITER_SITES: usize = 10;
    const MAX_SITE_CONSUMERS: usize = 3;

    for (id, g) in &missing_tag_sites {
        if !g.team && g.inherited && template_tag_has_producer.contains(id) {
            continue;
        }
        let mut consumers: Vec<&str> = g.consumers.iter().copied().collect();
        consumers.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let total_consumers = consumers.len();
        let truncated = total_consumers > MAX_CONSUMER_SAMPLE;
        let sample: Vec<&str> = if truncated {
            consumers[..MAX_CONSUMER_SAMPLE].to_vec()
        } else {
            consumers
        };
        let mut extra = BTreeMap::new();
        extra.insert("tag".to_string(), json!(g.tag));
        extra.insert("tagScope".to_string(), json!(if g.team { "team" } else { "unit" }));
        extra.insert("consumerCount".to_string(), json!(total_consumers));
        extra.insert("consumerPaths".to_string(), json!(sample));
        if truncated {
            extra.insert("consumersTruncated".to_string(), json!(true));
        }
        extra.insert(
            "scanScope".to_string(),
            json!(if g.team {
                "本项目的有效 addGlobalTeamTags"
            } else {
                "各消费单位的有效核心 tags 与 temporarilyAddTags"
            }),
        );
        extra.insert(
            "exclusions".to_string(),
            json!("地图、依赖模组、转换来的单位和运行时传入标签需另查"),
        );
        report(
            "RWMOD_TAG_PRODUCER_UNSEEN",
            format!(
                "有效配置中未找到为{}提供标签「{}」的声明。",
                if g.team { "队伍" } else { "本单位" },
                g.tag
            ),
            g.consumer_path,
            g.prop,
            extra,
            DiagnosticSeverity::Info,
        );
    }

    for g in dense.values() {
        let mut intervals: Vec<u32> = g.cadence.iter().copied().collect();
        intervals.sort_unstable();
        let min_cad = intervals.first().copied().unwrap_or(1);
        let mut consumers: Vec<&str> = g.consumers.iter().copied().collect();
        consumers.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let total_consumers = consumers.len();
        let truncated = total_consumers > MAX_CONSUMER_SAMPLE;
        let sample: Vec<&str> = if truncated {
            consumers[..MAX_CONSUMER_SAMPLE].to_vec()
        } else {
            consumers
        };
        let mut extra = BTreeMap::new();
        extra.insert("condition".to_string(), json!(g.prop.value));
        extra.insert("intervalTicks".to_string(), json!(intervals));
        extra.insert("consumerCount".to_string(), json!(total_consumers));
        extra.insert("consumerPaths".to_string(), json!(sample));
        if truncated {
            extra.insert("consumersTruncated".to_string(), json!(true));
        }
        extra.insert("maxDenseConditionsPerUnit".to_string(), json!(g.unit_condition_count));
        extra.insert(
            "scanScope".to_string(),
            json!("有效 autoTrigger 条件的声明检查周期；触发后冷却和真实运行负载需另测"),
        );
        report(
            "RWMOD_HIGH_FREQUENCY_AUTO_TRIGGER",
            format!(
                "自动条件最多每 {min_cad} Tick 检查一次，源位置参与 {total_consumers} 个单位。"
            ),
            g.consumer_path,
            g.prop,
            extra,
            DiagnosticSeverity::Info,
        );
    }

    for (res_name, by_site) in &resource_writers {
        if by_site.len() < 2 {
            continue;
        }
        let writers: Vec<(&str, &EffectiveProperty)> = by_site.values().copied().collect();
        let mut grouped: HashMap<(&str, &str, &str, usize), (&str, &EffectiveProperty, HashSet<&str>)> =
            HashMap::new();
        for &(cp, prop) in &writers {
            let key = (
                prop.source_path.as_str(),
                prop.source_section.as_str(),
                prop.source_key.as_str(),
                prop.range.start_byte,
            );
            let entry = grouped
                .entry(key)
                .or_insert_with(|| (cp, prop, HashSet::new()));
            entry.2.insert(cp);
        }
        let mut unique_sites: Vec<(&str, &EffectiveProperty, HashSet<&str>)> =
            grouped.into_values().collect();
        unique_sites.sort_by(|a, b| {
            cmp_en(&a.1.source_path, &b.1.source_path)
                .then_with(|| a.1.range.start_byte.cmp(&b.1.range.start_byte))
        });
        let overwrite_count = unique_sites
            .iter()
            .filter(|(_, p, _)| p.key == "setResourcesWithLogic")
            .count();
        let writer_site_count = unique_sites.len();
        let writers_truncated = writer_site_count > MAX_WRITER_SITES;
        let writers_json: Vec<Value> = unique_sites
            .iter()
            .take(MAX_WRITER_SITES)
            .map(|(_, p, consumers)| {
                let mut sorted: Vec<&str> = consumers.iter().copied().collect();
                sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                let mut m = location_json(p);
                if let Some(obj) = m.as_object_mut() {
                    obj.insert("consumerCount".to_string(), json!(sorted.len()));
                    if sorted.len() == 1 {
                        obj.insert("consumerPath".to_string(), json!(sorted[0]));
                    } else {
                        let sample: Vec<&str> = sorted.iter().copied().take(MAX_SITE_CONSUMERS).collect();
                        obj.insert("sampleConsumers".to_string(), json!(sample));
                        if sorted.len() > MAX_SITE_CONSUMERS {
                            obj.insert("consumersTruncated".to_string(), json!(true));
                        }
                    }
                }
                m
            })
            .collect();
        let mut extra = BTreeMap::new();
        extra.insert("resource".to_string(), json!(res_name));
        extra.insert("writerSiteCount".to_string(), json!(writer_site_count));
        extra.insert("effectiveWriteCount".to_string(), json!(writers.len()));
        extra.insert("overwriteCount".to_string(), json!(overwrite_count));
        extra.insert("writers".to_string(), json!(writers_json));
        if writers_truncated {
            extra.insert("writersTruncated".to_string(), json!(true));
        }
        extra.insert(
            "scanScope".to_string(),
            json!("有效 setResourcesWithLogic、addResources、addResourcesWithLogic 与 generation_resources 的全局资源目标"),
        );
        report(
            "RWMOD_GLOBAL_RESOURCE_MULTIPLE_WRITERS",
            format!(
                "全局资源「{res_name}」存在 {writer_site_count} 个源写入位置（覆盖 {} 次有效写入，其中 {overwrite_count} 处覆盖写入）。",
                writers.len()
            ),
            unique_sites[0].0,
            unique_sites[0].1,
            extra,
            DiagnosticSeverity::Info,
        );
    }

    diagnostics
}
