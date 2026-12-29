//! 有效配置继承解析（copyFrom、all-units.template、@copyFrom_skipThisSection、@copyFromSection）
//! 与原版 1.15 静态宏定义/算术展开器。

use crate::diagnostics::{create_diagnostic, DiagnosticInput};
use crate::error::CoreError;
use crate::paths::path_key;
use crate::types::{
    EffectiveProperty, EffectiveResult, EffectiveSectionDef, IndexedConfigFile, OverriddenValue,
    ProjectReference,
};
use regex::Regex;
use indexmap::IndexMap;
use rwmod_parser::CstNode;
use rwmod_schema::{cmp_en, Diagnostic, DiagnosticCategory, DiagnosticSeverity, ProjectConfig};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

pub struct EffectiveIndex<'a> {
    pub config: &'a ProjectConfig,
    pub config_files: &'a [IndexedConfigFile],
    pub references: &'a [ProjectReference],
}

pub struct EffectiveLookups<'a> {
    pub files: HashMap<String, &'a IndexedConfigFile>,
    pub parents: HashMap<String, Vec<String>>,
    pub directory_templates: HashMap<String, String>,
}

impl<'a> EffectiveLookups<'a> {
    pub fn build(index: &'a EffectiveIndex<'a>) -> Self {
        let mut files = HashMap::with_capacity(index.config_files.len());
        for f in index.config_files {
            files.insert(path_key(&f.path), f);
        }
        let mut parents: HashMap<String, Vec<String>> = HashMap::new();
        let mut directory_templates: HashMap<String, String> = HashMap::new();
        let mut latest_copy_from: HashMap<String, usize> = HashMap::new();

        for r in index.references {
            if r.kind != "fileInherits" || r.external || r.resolved_symbol_ids.is_empty() {
                continue;
            }
            let key = path_key(&r.path);
            match r.property_key.as_deref() {
                Some("@all-units.template") => {
                    directory_templates.insert(key, r.target.clone());
                }
                Some("copyFrom") => {
                    let pos = r
                        .value_range
                        .or(r.range)
                        .map(|sp| sp.start_byte)
                        .unwrap_or(0);
                    let prev = latest_copy_from.get(&key).copied();
                    if prev.is_some_and(|p| pos < p) {
                        continue;
                    }
                    let entry = parents.entry(key.clone()).or_default();
                    if prev.is_some_and(|p| pos > p) {
                        entry.clear();
                    }
                    entry.push(r.target.clone());
                    latest_copy_from.insert(key, pos);
                }
                _ => {}
            }
        }
        Self {
            files,
            parents,
            directory_templates,
        }
    }
}

pub fn auto_trigger_interval_ticks(rate: &str) -> Option<u32> {
    match rate.trim().to_ascii_lowercase().as_str() {
        "everyframe" => Some(1),
        "every4frames" => Some(4),
        "every8frames" => Some(8),
        _ => None,
    }
}

pub fn is_loadable_entry(file: &IndexedConfigFile) -> bool {
    if !file.path.to_ascii_lowercase().ends_with(".ini") {
        return false;
    }
    let mut dont_load: Option<&str> = None;
    for node in &file.document.nodes {
        if let CstNode::Property {
            section: Some(sec),
            key,
            value,
            ..
        } = node
        {
            if sec == "core" && key == "dont_load" {
                dont_load = Some(value.as_str());
            }
        }
    }
    !matches!(
        dont_load.map(|v| v.to_ascii_lowercase()).as_deref(),
        Some("true" | "1")
    )
}

pub fn resolve_effective(
    index: &EffectiveIndex<'_>,
    lookups: &EffectiveLookups<'_>,
    path: &str,
    section_filter: Option<&str>,
) -> Result<EffectiveResult, CoreError> {
    let mut result = resolve_unfiltered(index, lookups, path)?;
    if let Some(sec_filter) = section_filter {
        let target = sec_filter.to_lowercase();
        result.sections.retain(|s| s.name.to_lowercase() == target);
        result
            .properties
            .retain(|p| p.section.to_lowercase() == target);
    }
    Ok(result)
}

fn macro_placeholder_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\$\{([^}]*)\}").unwrap())
}

fn macro_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z_][A-Za-z_.0-9]*").unwrap())
}

fn macro_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?:\d+(?:\.\d*)?|\.\d+)|[a-z]+|\S").unwrap())
}

fn is_numeric_str(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() {
        return false;
    }
    let s = s.strip_prefix(['+', '-']).unwrap_or(s);
    if s.is_empty() {
        return false;
    }
    let mut dots = 0usize;
    let mut digits = 0usize;
    for b in s.bytes() {
        if b == b'.' {
            dots += 1;
            if dots > 1 {
                return false;
            }
        } else if b.is_ascii_digit() {
            digits += 1;
        } else {
            return false;
        }
    }
    digits > 0
}

fn expand_macro<F>(expression: &str, lookup: F) -> Result<String, ()>
where
    F: Fn(&str) -> Option<String>,
{
    let math = expression
        .bytes()
        .any(|b| matches!(b, b'*' | b'/' | b'+' | b'(' | b')' | b'^' | b'%' | b'-'));
    let trimmed = expression.trim();

    let mut substituted = String::with_capacity(trimmed.len());
    let mut last = 0usize;
    for m in macro_ident_re().find_iter(trimmed) {
        substituted.push_str(&trimmed[last..m.start()]);
        let name = m.as_str();
        if math && matches!(name, "int" | "cos" | "sin" | "sqrt" | "tan") {
            substituted.push_str(name);
        } else {
            let val = lookup(name).ok_or(())?;
            if val.contains("${") || (math && !is_numeric_str(&val)) {
                return Err(());
            }
            substituted.push_str(&val);
        }
        last = m.end();
    }
    substituted.push_str(&trimmed[last..]);

    if !math {
        return Ok(substituted);
    }

    let tokens: Vec<&str> = macro_token_re()
        .find_iter(&substituted)
        .map(|m| m.as_str())
        .collect();
    let mut pos = 0usize;

    fn factor(tokens: &[&str], pos: &mut usize) -> Result<f64, ()> {
        let tok = *tokens.get(*pos).ok_or(())?;
        *pos += 1;
        if tok == "+" || tok == "-" {
            let v = factor(tokens, pos)?;
            return Ok(if tok == "-" { -v } else { v });
        }
        let mut val = if tok == "(" {
            let v = sum(tokens, pos)?;
            if tokens.get(*pos).copied() != Some(")") {
                return Err(());
            }
            *pos += 1;
            v
        } else if matches!(tok, "int" | "sqrt" | "sin" | "cos" | "tan") {
            let arg = factor(tokens, pos)?;
            match tok {
                "int" => arg.trunc(),
                "sqrt" => arg.sqrt(),
                "sin" => (arg * std::f64::consts::PI / 180.0).sin(),
                "cos" => (arg * std::f64::consts::PI / 180.0).cos(),
                "tan" => (arg * std::f64::consts::PI / 180.0).tan(),
                _ => unreachable!(),
            }
        } else if tok.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
            tok.parse::<f64>().map_err(|_| ())?
        } else {
            return Err(());
        };

        if tokens.get(*pos).copied() == Some("^") {
            *pos += 1;
            let exp = factor(tokens, pos)?;
            val = val.powf(exp);
        }
        Ok(val)
    }

    fn term(tokens: &[&str], pos: &mut usize) -> Result<f64, ()> {
        let mut val = factor(tokens, pos)?;
        while let Some(&op) = tokens.get(*pos) {
            if !matches!(op, "*" | "/" | "%") {
                break;
            }
            *pos += 1;
            let next = factor(tokens, pos)?;
            val = match op {
                "*" => val * next,
                "/" => val / next,
                "%" => val % next,
                _ => unreachable!(),
            };
        }
        Ok(val)
    }

    fn sum(tokens: &[&str], pos: &mut usize) -> Result<f64, ()> {
        let mut val = term(tokens, pos)?;
        while let Some(&op) = tokens.get(*pos) {
            if !matches!(op, "+" | "-") {
                break;
            }
            *pos += 1;
            let next = term(tokens, pos)?;
            val = if op == "-" { val - next } else { val + next };
        }
        Ok(val)
    }

    let result = sum(&tokens, &mut pos)?;
    if pos != tokens.len() || !result.is_finite() {
        return Err(());
    }
    if result.fract() == 0.0 && result.abs() < (1i64 << 53) as f64 {
        Ok((result as i64).to_string())
    } else {
        Ok(result.to_string())
    }
}

fn resolve_unfiltered(
    index: &EffectiveIndex<'_>,
    lookups: &EffectiveLookups<'_>,
    path: &str,
) -> Result<EffectiveResult, CoreError> {
    let entry = *lookups
        .files
        .get(&path_key(path))
        .ok_or_else(|| CoreError::NotFound(format!("项目中不存在配置文件：{path}")))?;
    let entry_loadable = is_loadable_entry(entry);
    let consumer_path = entry.path.clone();

    let mut diagnostics: Vec<Diagnostic> = Vec::new();
    let mut definitions: Vec<EffectiveSectionDef> = Vec::new();
    let mut seen_defs: HashSet<String> = HashSet::new();
    let mut sections: IndexMap<String, IndexMap<String, EffectiveProperty>> = IndexMap::new();
    let mut section_order: Vec<String> = Vec::new();
    let mut order: Vec<String> = Vec::new();
    let mut active: Vec<String> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();

    #[allow(clippy::too_many_arguments)]
    fn merge<'a>(
        file: &'a IndexedConfigFile,
        depth: usize,
        project_id: &str,
        entry_loadable: bool,
        consumer_path: &str,
        lookups: &EffectiveLookups<'a>,
        diagnostics: &mut Vec<Diagnostic>,
        definitions: &mut Vec<EffectiveSectionDef>,
        seen_defs: &mut HashSet<String>,
        sections: &mut IndexMap<String, IndexMap<String, EffectiveProperty>>,
        section_order: &mut Vec<String>,
        order: &mut Vec<String>,
        active: &mut Vec<String>,
        visited: &mut HashSet<String>,
    ) {
        let key = path_key(&file.path);
        if active.contains(&key) || depth > 10 {
            let mut cycle = active.clone();
            cycle.push(key);
            let mut inp = DiagnosticInput::new(
                project_id,
                if depth > 10 {
                    "RWMOD_INHERITANCE_DEPTH"
                } else {
                    "RWMOD_INHERITANCE_CYCLE"
                },
                DiagnosticCategory::Reference,
                DiagnosticSeverity::Error,
                format!("文件继承超过范围：{}", cycle.join(" -> ")),
            );
            inp.engine_fatal = entry_loadable;
            inp.path = Some(file.path.clone());
            inp.details.insert("cycle".to_string(), json!(cycle));
            inp.details
                .insert("consumerPath".to_string(), json!(consumer_path));
            diagnostics.push(create_diagnostic(inp));
            return;
        }
        if !visited.insert(key.clone()) {
            return;
        }
        active.push(key.clone());
        order.insert(0, file.path.clone());

        let skipped: HashSet<String> = sections
            .iter()
            .filter_map(|(sec, props)| {
                let skip = props
                    .get("@copyFrom_skipThisSection")
                    .map(|p| matches!(p.value.to_ascii_lowercase().as_str(), "true" | "1"))
                    .unwrap_or(false);
                if skip {
                    Some(sec.clone())
                } else {
                    None
                }
            })
            .collect();

        let mut local: IndexMap<String, IndexMap<String, EffectiveProperty>> = IndexMap::new();
        for node in &file.document.nodes {
            match node {
                CstNode::Section {
                    name, name_range, ..
                } => {
                    if !skipped.contains(name) {
                        if seen_defs.insert(name.clone()) {
                            definitions.push(EffectiveSectionDef {
                                name: name.clone(),
                                path: file.path.clone(),
                                range: *name_range,
                            });
                        }
                        local.entry(name.clone()).or_default();
                    }
                }
                CstNode::Property {
                    section: Some(sec),
                    key: prop_key,
                    value,
                    raw_value,
                    value_range,
                    ..
                } => {
                    if skipped.contains(sec) {
                        continue;
                    }
                    let props = local.entry(sec.clone()).or_default();
                    let mut overridden = Vec::new();
                    if let Some(prior) = props.get(prop_key) {
                        overridden = prior.overridden.clone();
                        overridden.push(OverriddenValue {
                            source_path: prior.source_path.clone(),
                            range: prior.range,
                            value: prior.value.clone(),
                        });
                    }
                    props.insert(
                        prop_key.clone(),
                        EffectiveProperty {
                            section: sec.clone(),
                            key: prop_key.clone(),
                            value: value.clone(),
                            raw_value: raw_value.trim().to_string(),
                            source_path: file.path.clone(),
                            source_section: sec.clone(),
                            source_key: prop_key.clone(),
                            range: *value_range,
                            overridden,
                        },
                    );
                }
                _ => {}
            }
        }

        for (sec, local_props) in local {
            if !sections.contains_key(&sec) {
                section_order.push(sec.clone());
            }
            let current = sections.entry(sec).or_default();
            for (k, prop) in local_props {
                if let Some(prior) = current.get_mut(&k) {
                    let mut next_overridden = prop.overridden;
                    next_overridden.push(OverriddenValue {
                        source_path: prop.source_path,
                        range: prop.range,
                        value: prop.value,
                    });
                    next_overridden.extend(prior.overridden.drain(..));
                    prior.overridden = next_overridden;
                } else {
                    current.insert(k, prop);
                }
            }
        }

        if let Some(parent_list) = lookups.parents.get(&key) {
            for parent_path in parent_list.iter().rev() {
                if let Some(&parent_file) = lookups.files.get(&path_key(parent_path)) {
                    merge(
                        parent_file,
                        depth + 1,
                        project_id,
                        entry_loadable,
                        consumer_path,
                        lookups,
                        diagnostics,
                        definitions,
                        seen_defs,
                        sections,
                        section_order,
                        order,
                        active,
                        visited,
                    );
                }
            }
        }
        active.pop();
    }

    merge(
        entry,
        0,
        &index.config.project_id,
        entry_loadable,
        &consumer_path,
        lookups,
        &mut diagnostics,
        &mut definitions,
        &mut seen_defs,
        &mut sections,
        &mut section_order,
        &mut order,
        &mut active,
        &mut visited,
    );

    if let Some(tpl_path) = lookups.directory_templates.get(&path_key(&entry.path)) {
        if let Some(&tpl_file) = lookups.files.get(&path_key(tpl_path)) {
            merge(
                tpl_file,
                1,
                &index.config.project_id,
                entry_loadable,
                &consumer_path,
                lookups,
                &mut diagnostics,
                &mut definitions,
                &mut seen_defs,
                &mut sections,
                &mut section_order,
                &mut order,
                &mut active,
                &mut visited,
            );
        }
    }

    // 解析节继承 `@copyFromSection`
    let mut reported: HashSet<String> = HashSet::new();
    let mut memo: HashMap<(String, usize), IndexMap<String, EffectiveProperty>> = HashMap::new();

    #[allow(clippy::too_many_arguments)]
    fn report_diag(
        project_id: &str,
        consumer_path: &str,
        code: &str,
        message: String,
        prop: &EffectiveProperty,
        extra: BTreeMap<String, Value>,
        engine_fatal: bool,
        reported: &mut HashSet<String>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        let name_tag = extra
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let id = format!("{code}\0{}\0{}\0{name_tag}", prop.source_path, prop.range.start_byte);
        if !reported.insert(id) {
            return;
        }
        let mut inp = DiagnosticInput::new(
            project_id,
            code,
            DiagnosticCategory::Reference,
            if code == "RWMOD_MACRO_DYNAMIC_EXPONENT" { DiagnosticSeverity::Warning } else { DiagnosticSeverity::Error },
            message,
        );
        inp.path = Some(prop.source_path.clone());
        inp.range = Some(prop.range);
        inp.engine_fatal = engine_fatal;
        inp.details = extra;
        inp.details
            .insert("consumerPath".to_string(), json!(consumer_path));
        inp.details
            .insert("section".to_string(), json!(prop.section));
        inp.details.insert("key".to_string(), json!(prop.key));
        diagnostics.push(create_diagnostic(inp));
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_section(
        sec: &str,
        depth: usize,
        active: &[String],
        sections: &IndexMap<String, IndexMap<String, EffectiveProperty>>,
        memo: &mut HashMap<(String, usize), IndexMap<String, EffectiveProperty>>,
        project_id: &str,
        consumer_path: &str,
        entry_loadable: bool,
        reported: &mut HashSet<String>,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> IndexMap<String, EffectiveProperty> {
        let local = sections.get(sec);
        let directive = local.and_then(|m| m.get("@copyFromSection"));
        if let Some(cycle_at) = active.iter().position(|s| s == sec) {
            if let Some(dir) = directive {
                let mut cycle: Vec<String> = active[cycle_at..].to_vec();
                cycle.push(sec.to_string());
                let mut extra = BTreeMap::new();
                extra.insert("cycle".to_string(), json!(cycle));
                report_diag(
                    project_id,
                    consumer_path,
                    "RWMOD_INHERITANCE_CYCLE",
                    format!("检测到节继承环：{}", cycle.join(" -> ")),
                    dir,
                    extra,
                    entry_loadable,
                    reported,
                    diagnostics,
                );
            }
            return IndexMap::new();
        }
        let cache_key = (sec.to_string(), depth);
        if let Some(cached) = memo.get(&cache_key) {
            return cached.clone();
        }

        let mut resolved: IndexMap<String, EffectiveProperty> = IndexMap::new();
        let display_section = directive
            .map(|d| d.section.as_str())
            .or_else(|| local.and_then(|m| m.values().next().map(|p| p.section.as_str())))
            .unwrap_or(sec);

        if let Some(dir) = directive {
            if depth > 10 {
                let mut extra = BTreeMap::new();
                extra.insert("section".to_string(), json!(display_section));
                report_diag(
                    project_id,
                    consumer_path,
                    "RWMOD_INHERITANCE_DEPTH",
                    format!("节继承超过 10 层：{display_section}"),
                    dir,
                    extra,
                    entry_loadable,
                    reported,
                    diagnostics,
                );
            } else {
                let targets: Vec<&str> = dir
                    .value
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                let mut next_active = active.to_vec();
                next_active.push(sec.to_string());
                for target in targets.into_iter().rev() {
                    if sections.get(target).is_none_or(|m| m.is_empty()) {
                        let mut extra = BTreeMap::new();
                        extra.insert("target".to_string(), json!(target));
                        report_diag(
                            project_id,
                            consumer_path,
                            "RWMOD_REFERENCE_UNKNOWN",
                            format!("无法解析节继承：{target}"),
                            dir,
                            extra,
                            entry_loadable,
                            reported,
                            diagnostics,
                        );
                    }
                    let inherited = resolve_section(
                        target,
                        depth + 1,
                        &next_active,
                        sections,
                        memo,
                        project_id,
                        consumer_path,
                        entry_loadable,
                        reported,
                        diagnostics,
                    );
                    for (k, prop) in inherited {
                        if k == "@copyFromSection" || prop.value == "IGNORE" {
                            continue;
                        }
                        if let Some(prior) = resolved.get_mut(&k) {
                            let mut next_ov = prop.overridden;
                            next_ov.push(OverriddenValue {
                                source_path: prop.source_path,
                                range: prop.range,
                                value: prop.value,
                            });
                            next_ov.extend(prior.overridden.drain(..));
                            prior.overridden = next_ov;
                        } else {
                            let mut p = prop;
                            p.section = display_section.to_string();
                            resolved.insert(k, p);
                        }
                    }
                }
            }
        }

        if let Some(local_map) = local {
            for (k, prop) in local_map {
                if let Some(prior) = resolved.shift_remove(k) {
                    let mut ov = prior.overridden;
                    ov.push(OverriddenValue {
                        source_path: prior.source_path,
                        range: prior.range,
                        value: prior.value,
                    });
                    ov.extend(prop.overridden.iter().cloned());
                    let mut p = prop.clone();
                    p.overridden = ov;
                    resolved.insert(k.clone(), p);
                } else {
                    resolved.insert(k.clone(), prop.clone());
                }
            }
        }
        memo.insert(cache_key, resolved.clone());
        resolved
    }

    let mut effective: Vec<EffectiveProperty> = Vec::new();
    for sec in &section_order {
        let map = resolve_section(
            sec,
            0,
            &[],
            &sections,
            &mut memo,
            &index.config.project_id,
            &consumer_path,
            entry_loadable,
            &mut reported,
            &mut diagnostics,
        );
        effective.extend(map.into_values());
    }

    // 静态宏定义收集与展开
    let mut globals: IndexMap<String, EffectiveProperty> = IndexMap::new();
    let mut locals: IndexMap<String, IndexMap<String, EffectiveProperty>> = IndexMap::new();
    let mut values: HashMap<(String, String), String> = HashMap::with_capacity(effective.len());
    for prop in &effective {
        values.insert((prop.section.clone(), prop.key.clone()), prop.value.clone());
    }

    let skip_macro_sec = |s: &str| s.starts_with("comment_") || s.starts_with("template_");

    for prop in &effective {
        let (is_global, raw_name) = if let Some(rest) = prop.key.strip_prefix("@global ") {
            (true, rest)
        } else if let Some(rest) = prop.key.strip_prefix("@define ") {
            if skip_macro_sec(&prop.section) {
                continue;
            }
            (false, rest)
        } else {
            continue;
        };
        if prop.value == "IGNORE" {
            continue;
        }
        let name = raw_name.trim();
        let valid = !name.is_empty()
            && !name
                .chars()
                .any(|c| matches!(c, ' ' | '}' | '$' | '.' | '{' | '-' | '+' | ':' | '('))
            && !name.chars().next().is_some_and(|c| c.is_ascii_digit());
        let collides_section = sections.get(name).is_some_and(|m| !m.is_empty());
        if !valid || collides_section {
            let mut extra = BTreeMap::new();
            extra.insert("name".to_string(), json!(name));
            extra.insert(
                "reason".to_string(),
                json!(if valid {
                    "sectionNameCollision"
                } else {
                    "invalidName"
                }),
            );
            report_diag(
                &index.config.project_id,
                &consumer_path,
                "RWMOD_MACRO_INVALID_DEFINITION",
                format!("原版拒绝静态宏定义：{}", prop.key),
                prop,
                extra,
                entry_loadable,
                &mut reported,
                &mut diagnostics,
            );
        }
        if prop.value.contains("${") {
            let mut extra = BTreeMap::new();
            extra.insert("name".to_string(), json!(name));
            report_diag(
                &index.config.project_id,
                &consumer_path,
                "RWMOD_MACRO_DYNAMIC_DEFINITION",
                format!("宏定义不能引用动态值：{}", prop.key),
                prop,
                extra,
                entry_loadable,
                &mut reported,
                &mut diagnostics,
            );
        }
        if is_global {
            globals.insert(name.to_string(), prop.clone());
        } else {
            locals
                .entry(prop.section.clone())
                .or_default()
                .insert(name.to_string(), prop.clone());
        }
    }

    let mut expanded = Vec::with_capacity(effective.len());
    for prop in effective {
        if !prop.value.contains("${")
            || skip_macro_sec(&prop.section)
            || prop.key.starts_with("@global ")
            || prop.key.starts_with("@define ")
        {
            expanded.push(prop);
            continue;
        }

        let mut new_val = String::with_capacity(prop.value.len());
        let mut last = 0usize;
        for cap in macro_placeholder_re().captures_iter(&prop.value) {
            let full = cap.get(0).unwrap();
            let expr = cap.get(1).unwrap().as_str();
            new_val.push_str(&prop.value[last..full.start()]);
            static WORDS: OnceLock<Regex> = OnceLock::new();
            let words = WORDS.get_or_init(|| Regex::new(r"[\p{L}\p{M}_][\p{L}\p{M}\p{N}_]*").unwrap());
            let definition = |name:&str| locals.get(&prop.section).and_then(|m|m.get(name)).or_else(||globals.get(name));
            let text = expr.trim();
            let mut names: Vec<_> = words.find_iter(text).map(|m| m.as_str()).filter(|s|!s.is_ascii()).collect();
            if definition(text).is_some() && (!text.is_ascii() || !text.bytes().all(|ch| ch.is_ascii_alphanumeric() || ch==b'_')) {
                names.push(text);
            }
            for name in names {
                let mut extra = BTreeMap::from([("name".into(),json!(name)), ("expression".into(),json!(expr))]);
                if let Some(source)=definition(name) {
                    extra.insert("definition".into(),json!({"path":source.source_path,"section":source.source_section,"key":source.source_key,"range":source.range}));
                }
                report_diag(&index.config.project_id,&consumer_path,"RWMOD_MACRO_UNSUPPORTED_NAME",
                    format!("原版静态宏插值无法引用名称「{name}」"), &prop,extra,false,&mut reported,&mut diagnostics);
            }
            let res = expand_macro(expr, |name| {
                if let Some((sec_part, key_part)) = name.split_once('.') {
                    if !key_part.contains('.') {
                        let target_sec = if sec_part == "section" {
                            prop.section.as_str()
                        } else {
                            sec_part
                        };
                        return values
                            .get(&(target_sec.to_string(), key_part.to_string()))
                            .filter(|v| v.as_str() != "IGNORE")
                            .cloned();
                    }
                }
                locals
                    .get(&prop.section)
                    .and_then(|m| m.get(name))
                    .or_else(|| globals.get(name))
                    .map(|p| p.value.clone())
            });
            match res {
                Ok(v) => {
                    if matches!(prop.key.to_ascii_lowercase().as_str(),"addresourceswithlogic"|"setresourceswithlogic")
                        && expr.contains(['*','/','+','(',')','^','%','-'])
                        && v.parse::<f64>().is_ok_and(|n|n.abs()>0. && n.abs()<0.001) {
                        let extra=BTreeMap::from([("expression".into(),json!(expr)),("expanded".into(),json!(v))]);
                        report_diag(&index.config.project_id,&consumer_path,"RWMOD_MACRO_DYNAMIC_EXPONENT",
                            format!("动态资源宏 {} 的结果 {v} 可能被原版写成负指数，建议拆开运算或直接写小数",full.as_str()),&prop,extra,false,&mut reported,&mut diagnostics);
                    }
                    new_val.push_str(&v);
                },
                Err(()) => {
                    let mut extra = BTreeMap::new();
                    extra.insert("expression".to_string(), json!(expr));
                    report_diag(
                        &index.config.project_id,
                        &consumer_path,
                        "RWMOD_MACRO_UNRESOLVED",
                        format!("无法解析静态宏：{}", full.as_str()),
                        &prop,
                        extra,
                        entry_loadable,
                        &mut reported,
                        &mut diagnostics,
                    );
                    new_val.push_str(full.as_str());
                }
            }
            last = full.end();
        }
        new_val.push_str(&prop.value[last..]);

        let mut p = prop;
        p.value = new_val;
        expanded.push(p);
    }

    expanded.sort_by(|a, b| cmp_en(&a.section, &b.section).then_with(|| cmp_en(&a.key, &b.key)));

    Ok(EffectiveResult {
        path: entry.path.clone(),
        loadable: entry_loadable,
        inheritance_order: order,
        sections: definitions,
        properties: expanded,
        diagnostics,
    })
}
