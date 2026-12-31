//! RWMod 静态项目分析器：符号提取、引用提取与解析、有效继承展开、
//! 类型/范围/枚举/必填属性诊断、继承环检测与孤立素材分析。
//! 所有查找均使用 HashMap/HashSet O(1) 索引，彻底消除 O(N^2) 热点。

use crate::diagnostics::{create_diagnostic, DiagnosticInput};
use crate::effective::{is_loadable_entry, resolve_effective, EffectiveIndex, EffectiveLookups};
use crate::paths::{normalize_relative_path, path_key};
use crate::types::{
    EffectiveProperty, EffectiveResult, IndexedAsset, IndexedConfigFile, ProjectReference,
    ProjectSymbol,
};
use regex::Regex;
use rwmod_parser::{ByteSpan, CstNode};
use rwmod_schema::{
    cmp_en, make_stable_id, Diagnostic, DiagnosticCategory, DiagnosticSeverity, ProjectConfig,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

mod validation;

const ENTITY_PREFIXES: &[(&str, &str)] = &[
    ("hiddenaction_", "action"),
    ("global_resource_", "resource"),
    ("projectile_", "projectile"),
    ("animation_", "animation"),
    ("resource_", "resource"),
    ("turret_", "turret"),
    ("action_", "action"),
    ("effect_", "effect"),
    ("decal_", "decal"),
    ("leg_", "leg"),
    ("arm_", "arm"),
    ("attachment_", "attachment"),
];

const REQUIRED_UNIT_PROPERTIES: &[(&str, &str)] = &[
    ("core", "name"),
    ("core", "mass"),
    ("core", "maxHp"),
    ("core", "price"),
    ("core", "radius"),
    ("graphics", "image"),
    ("movement", "movementType"),
    ("attack", "canAttack"),
];

const STRICT_BOOLEAN_KEYS: &[&str] = &[
    "canattack",
    "canshoot",
    "drawunderallunits",
    "drawoverbody",
    "ignoremoveorders",
    "instantreuselast",
    "instantreuselast_alsochangeturretaim",
    "isbuilder",
    "lockrotation",
    "notpassivelytargetedbyotherunits",
    "redirectdamagetoparent",
    "redirectdamagetoparent_shieldonly",
    "resetrotationwhennotattacking",
    "setdrawlayeronbottom",
    "setdrawlayerontop",
    "slave",
    "switchpricewithstreamingcost",
    "teamcolorsusehue",
    "useasbuilder",
];

const INTEGER_KEYS: &[&str] = &[
    "strictlevel",
    "total_frames",
    "maxhp",
    "mass",
    "techlevel",
    "generation_delay",
    "radius",
    "displayradius",
    "fogofwarsightrange",
    "maxtransportingunits",
];

const NUMBER_KEYS: &[&str] = &[
    "x",
    "y",
    "buildspeed",
    "selfregenrate",
    "maxshield",
    "shieldregen",
    "energymax",
    "energyregen",
    "movespeed",
    "maxturnspeed",
    "acceleration",
    "deceleration",
    "turretsize",
    "turretturnspeed",
    "delay",
    "warmup",
    "life",
    "speed",
    "directdamage",
    "areadamage",
    "arearadius",
    "moveyaxisscaling",
    "ai_upgradepriority",
    "scaleturretimagesto",
    "resourcerate",
    "barrely",
    "size",
];

const BUILTIN_PRICE_TYPES: &[&str] = &[
    "credits",
    "energy",
    "hp",
    "shield",
    "ammo",
    "hasFlag",
    "hasMissingFlag",
    "setFlag",
    "unsetFlag",
];

fn is_builtin_price_type(name: &str) -> bool {
    BUILTIN_PRICE_TYPES.contains(&name)
}

fn section_entity(section_name: &str) -> Option<(&'static str, &str)> {
    let lower = section_name.to_ascii_lowercase();
    for &(prefix, kind) in ENTITY_PREFIXES {
        if lower.starts_with(prefix) && section_name.len() > prefix.len() {
            return Some((kind, &section_name[prefix.len()..]));
        }
    }
    None
}

fn is_prose_key(key: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:display(?:text|description|name)|text|description)(?:_|$)").unwrap()
    });
    re.is_match(key)
}

fn split_top_level(value: &str, delimiters: &str) -> Vec<(usize, String)> {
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
            c if depth == 0 && delimiters.contains(c) => {
                out.push((start, value[start..idx].to_string()));
                start = idx + ch.len_utf8();
            }
            _ => {}
        }
    }
    out.push((start, value[start..].to_string()));
    out
}

fn clean_reference_target(value: &str) -> String {
    static UNITREF_RE: OnceLock<Regex> = OnceLock::new();
    static NS_RE: OnceLock<Regex> = OnceLock::new();
    static MULT_RE: OnceLock<Regex> = OnceLock::new();
    let s = value.trim();
    let s = UNITREF_RE
        .get_or_init(|| Regex::new(r"(?i)^unitref\s+").unwrap())
        .replace(s, "");
    let s = NS_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:CUSTOM|CORE|SHARED):").unwrap())
        .replace(&s, "");
    let s = MULT_RE
        .get_or_init(|| Regex::new(r"\*\s*\d+(?:\.\d+)?(?:\s*\([^)]*\))?$").unwrap())
        .replace(&s, "");
    s.trim().to_string()
}

fn symbol_id(kind: &str, path: &str, name: &str) -> String {
    make_stable_id(
        "symbol",
        &json!({
            "kind": kind,
            "path": path,
            "name": name,
        }),
    )
}

fn next_reference_id(
    counts: &mut HashMap<String, usize>,
    source_symbol_id: &str,
    kind: &str,
    path: &str,
    target: &str,
) -> String {
    let base = format!("{source_symbol_id}\0{kind}\0{path}\0{target}");
    let occ = counts.entry(base).or_insert(0);
    *occ += 1;
    make_stable_id(
        "reference",
        &json!({
            "sourceSymbolId": source_symbol_id,
            "kind": kind,
            "path": path,
            "target": target,
            "occurrence": *occ,
        }),
    )
}

fn external_namespace(value: &str) -> Option<&'static str> {
    let upper = value.trim().to_ascii_uppercase();
    if upper.starts_with("CORE:") {
        Some("CORE")
    } else if upper.starts_with("SHARED:") {
        Some("SHARED")
    } else {
        None
    }
}

fn resolve_local_path(from_file: &str, raw_target: &str, from_root: bool) -> Option<String> {
    let cleaned = raw_target.trim().replace('\\', "/");
    if cleaned.is_empty() {
        return None;
    }
    let rooted = from_root || cleaned.starts_with('/');
    let relative_target = if rooted {
        cleaned.trim_start_matches('/')
    } else {
        cleaned.as_str()
    };
    if relative_target.is_empty() {
        return None;
    }
    let joined = if rooted {
        relative_target.to_string()
    } else {
        let dir = match from_file.rsplit_once('/') {
            Some((d, _)) => d,
            None => "",
        };
        if dir.is_empty() {
            relative_target.to_string()
        } else {
            format!("{dir}/{relative_target}")
        }
    };
    normalize_relative_path(&joined).ok()
}

fn memory_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[\p{L}_][\p{L}\p{N}_]*$").unwrap())
}

fn memory_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^@memory\s+(.+)$").unwrap())
}

fn memory_read_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bmemory\.([\p{L}_][\p{L}\p{N}_]*)").unwrap())
}

fn dynamic_memory_read_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)readUnitMemory\s*\(\s*["']([\p{L}_][\p{L}\p{N}_]*)["']"#).unwrap())
}

fn memory_write_lhs_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=").unwrap())
}

fn parse_memory_declarations(value: &str) -> Vec<String> {
    static SPACE_RE: OnceLock<Regex> = OnceLock::new();
    static COLON_RE: OnceLock<Regex> = OnceLock::new();
    let space_re = SPACE_RE.get_or_init(|| Regex::new(r"^([^:\s]+)\s+([^:\s]+)$").unwrap());
    let colon_re = COLON_RE.get_or_init(|| Regex::new(r"^([^:\s]+)\s*:\s*([^:\s]+)$").unwrap());
    let mut out = Vec::new();
    for entry in value.split(',') {
        let normalized = entry.trim();
        let candidate = space_re
            .captures(normalized)
            .and_then(|c| c.get(2).map(|m| m.as_str()))
            .or_else(|| {
                colon_re
                    .captures(normalized)
                    .and_then(|c| c.get(1).map(|m| m.as_str()))
            });
        if let Some(name) = candidate {
            if memory_ident_re().is_match(name) {
                out.push(name.to_string());
            }
        }
    }
    out
}

fn parse_tags(raw: &str) -> Vec<String> {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"^[\p{L}\p{N}_.-]+$").unwrap());
    raw.split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("none") && tag_re.is_match(t))
        .map(str::to_string)
        .collect()
}

fn tag_targets(key: &str, value: &str) -> Vec<String> {
    static TAG_KEY_RE: OnceLock<Regex> = OnceLock::new();
    static PCT_RE: OnceLock<Regex> = OnceLock::new();
    static INLINE_TAG_RE: OnceLock<Regex> = OnceLock::new();
    let key_re = TAG_KEY_RE.get_or_init(|| Regex::new(r"(?i)(?:tag|tags|tagged)$").unwrap());
    let pct_re = PCT_RE.get_or_init(|| Regex::new(r"(?i)percentage$").unwrap());
    let inline_re = INLINE_TAG_RE
        .get_or_init(|| Regex::new(r#"(?i)\b(?:includes|withTags?|tag)\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap());
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    if key_re.is_match(key) && !pct_re.is_match(key) {
        for tag in parse_tags(value) {
            if seen.insert(tag.clone()) {
                out.push(tag);
            }
        }
    }
    if value.contains('=') {
        for cap in inline_re.captures_iter(value) {
            let raw = cap.get(1).or_else(|| cap.get(2)).map(|m| m.as_str()).unwrap_or("");
            for tag in parse_tags(raw) {
                if seen.insert(tag.clone()) {
                    out.push(tag);
                }
            }
        }
    }
    out
}

fn resource_targets(key: &str, value: &str) -> Vec<(usize, String)> {
    static SELF_RES_RE: OnceLock<Regex> = OnceLock::new();
    static RES_KEY_RE: OnceLock<Regex> = OnceLock::new();
    static RES_ASSIGN_RE: OnceLock<Regex> = OnceLock::new();
    let self_re = SELF_RES_RE.get_or_init(|| {
        Regex::new(r#"(?i)\bself\.resource(?:\s*\(\s*type\s*=\s*["']?([\p{L}_][\p{L}\p{N}_.-]*)["']?\s*(?:,|\))|\.([\p{L}_][\p{L}\p{N}_]*))"#).unwrap()
    });
    let key_re = RES_KEY_RE.get_or_init(|| Regex::new(r"(?i)(?:price|cost|resources?)").unwrap());
    let assign_re =
        RES_ASSIGN_RE.get_or_init(|| Regex::new(r"^\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*[:=]").unwrap());

    let mut out = Vec::new();
    if value.to_ascii_lowercase().contains("self.resource") {
        for cap in self_re.captures_iter(value) {
            if let Some(m) = cap.get(1).or_else(|| cap.get(2)) {
                out.push((m.start(), m.as_str().to_string()));
            }
        }
    }
    if !key_re.is_match(key) {
        return out;
    }
    for (offset, assignment) in split_top_level(value, ",|") {
        if let Some(cap) = assign_re.captures(&assignment) {
            out.push((offset + cap.get(1).unwrap().start(), cap[1].to_string()));
        }
    }
    out
}

struct AssetTarget {
    target: String,
    external: bool,
    external_namespace: Option<&'static str>,
    from_root: bool,
}

fn parse_asset_targets(value: &str, extensions: &HashSet<String>) -> Vec<AssetTarget> {
    static SHADOW_RE: OnceLock<Regex> = OnceLock::new();
    static NS_STRIP_RE: OnceLock<Regex> = OnceLock::new();
    static EXT_RE: OnceLock<Regex> = OnceLock::new();
    let shadow_re = SHADOW_RE.get_or_init(|| Regex::new(r"(?i)^SHADOW:").unwrap());
    let ns_strip_re = NS_STRIP_RE.get_or_init(|| Regex::new(r"(?i)^(?:CORE|SHARED|ROOT):").unwrap());
    let ext_re = EXT_RE
        .get_or_init(|| Regex::new(r"^(.*?\.[A-Za-z0-9]+)(?::[-+]?\d+(?:\.\d+)?)?(?:\*.*)?$").unwrap());

    let mut out = Vec::new();
    for raw_segment in value.split(',') {
        let trimmed = raw_segment.trim();
        if trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("AUTO")
            || trimmed.eq_ignore_ascii_case("NONE")
            || trimmed.eq_ignore_ascii_case("IGNORE")
            || trimmed.contains("${")
        {
            continue;
        }
        let no_shadow = shadow_re.replace(trimmed, "");
        let ns = external_namespace(&no_shadow);
        let external = ns.is_some();
        let from_root = no_shadow
            .as_bytes()
            .get(..5)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"ROOT:"));
        let stripped = ns_strip_re.replace(&no_shadow, "");
        let Some(cap) = ext_re.captures(&stripped) else {
            continue;
        };
        let target = cap[1].trim();
        if target.is_empty() {
            continue;
        }
        let ext = target
            .rsplit_once('.')
            .map(|(_, e)| format!(".{}", e.to_ascii_lowercase()))
            .unwrap_or_default();
        if !extensions.contains(&ext) {
            continue;
        }
        out.push(AssetTarget {
            target: target.to_string(),
            external,
            external_namespace: ns,
            from_root,
        });
    }
    out
}

fn source_symbol_id_for(file_path: &str, section: &str) -> String {
    if let Some((kind, entity_name)) = section_entity(section) {
        return symbol_id(kind, file_path, entity_name);
    }
    symbol_id("section", file_path, section)
}

fn is_map_thumbnail_paired_with_tmx(asset: &IndexedAsset) -> bool {
    let lower = asset.path.to_ascii_lowercase();
    if !lower.ends_with("_map.png") {
        return false;
    }
    let abs = asset.absolute_path.as_str();
    if abs.len() <= 8 {
        return false;
    }
    let stem = &abs[..abs.len() - 8];
    std::path::Path::new(&format!("{stem}.tmx")).exists()
        || std::path::Path::new(&format!("{stem}.TMX")).exists()
}

pub struct AnalysisResult {
    pub symbols: Vec<ProjectSymbol>,
    pub references: Vec<ProjectReference>,
    pub diagnostics: Vec<Diagnostic>,
    pub effective_by_entry: HashMap<String, EffectiveResult>,
}

pub fn build_symbols(
    config_files: &[IndexedConfigFile],
    assets: &[IndexedAsset],
) -> Vec<ProjectSymbol> {
    let mut symbols = Vec::with_capacity(config_files.len() * 8 + assets.len());
    let mut seen_ids: HashSet<String> = HashSet::new();

    let mut seen_tags_lower: HashSet<String> = HashSet::new();

    for asset in assets {
        let id = symbol_id("asset", &asset.path, &asset.path);
        if seen_ids.insert(id.clone()) {
            let mut metadata = BTreeMap::new();
            metadata.insert("contentHash".to_string(), json!(asset.content_hash));
            metadata.insert("size".to_string(), json!(asset.size));
            if let Some(vis) = &asset.visual {
                metadata.insert("visual".to_string(), serde_json::to_value(vis).unwrap_or(Value::Null));
            }
            symbols.push(ProjectSymbol {
                symbol_id: id,
                kind: "asset".to_string(),
                name: asset.path.clone(),
                path: asset.path.clone(),
                section: None,
                range: None,
                metadata,
            });
        }
    }

    for file in config_files {
        let file_id = symbol_id("file", &file.path, &file.path);
        if seen_ids.insert(file_id.clone()) {
            symbols.push(ProjectSymbol {
                symbol_id: file_id,
                kind: "file".to_string(),
                name: file.path.clone(),
                path: file.path.clone(),
                section: None,
                range: None,
                metadata: BTreeMap::from([
                    ("contentHash".into(), json!(file.content_hash)), ("size".into(), json!(file.size)),
                ]),
            });
        }

        let mut values = HashMap::<&str, BTreeMap<String, Value>>::new();
        for node in &file.document.nodes {
            if let CstNode::Property { section: Some(sec), key, value, .. } = node {
                values.entry(sec).or_default().insert(key.clone(), json!(value));
            }
        }
        let mut occurrences = HashMap::new();
        for node in &file.document.nodes {
            match node {
                CstNode::Section {
                    name, name_range, ..
                } => {
                    let count = occurrences.entry(name).or_insert(0);
                    *count += 1;
                    let identity = if *count == 1 { name.clone() } else { format!("{name}#{count}") };
                    let sec_id = symbol_id("section", &file.path, &identity);
                    let metadata = values.get(name.as_str()).cloned().unwrap_or_default();
                    if seen_ids.insert(sec_id.clone()) {
                        symbols.push(ProjectSymbol {
                            symbol_id: sec_id,
                            kind: "section".to_string(),
                            name: name.clone(),
                            path: file.path.clone(),
                            section: Some(name.clone()),
                            range: Some(*name_range),
                            metadata: metadata.clone(),
                        });
                    }
                    if let Some((kind, entity_name)) = section_entity(name) {
                        let mut eid = symbol_id(kind, &file.path, entity_name);
                        if seen_ids.contains(&eid) {
                            eid = symbol_id(kind, &file.path, &identity);
                        }
                        if seen_ids.insert(eid.clone()) {
                            symbols.push(ProjectSymbol {
                                symbol_id: eid,
                                kind: kind.to_string(),
                                name: entity_name.to_string(),
                                path: file.path.clone(),
                                section: Some(name.clone()),
                                range: Some(*name_range),
                                metadata,
                            });
                        }
                    }
                }
                CstNode::Property {
                    section: Some(sec),
                    key,
                    key_range,
                    value,
                    value_range,
                    ..
                } => {
                    let sec_l = sec.to_ascii_lowercase();
                    let key_l = key.to_ascii_lowercase();
                    if sec_l == "core" && key_l == "name" && !value.is_empty() {
                        let uid = symbol_id("unit", &file.path, value);
                        if seen_ids.insert(uid.clone()) {
                            let mut metadata = values.get(sec.as_str()).cloned().unwrap_or_default();
                            metadata.insert("loadable".to_string(), json!(false));
                            symbols.push(ProjectSymbol {
                                symbol_id: uid,
                                kind: "unit".to_string(),
                                name: value.clone(),
                                path: file.path.clone(),
                                section: Some(sec.clone()),
                                range: Some(*value_range),
                                metadata,
                            });
                        }
                    }
                    let mem_key_cap = memory_key_re().captures(key.trim());
                    if key_l == "defineunitmemory" || mem_key_cap.is_some() {
                        let mem_names: Vec<String> = if let Some(cap) = &mem_key_cap {
                            let candidate = cap[1].trim();
                            if memory_ident_re().is_match(candidate) {
                                vec![candidate.to_string()]
                            } else {
                                Vec::new()
                            }
                        } else {
                            parse_memory_declarations(value)
                        };
                        let range = if mem_key_cap.is_some() {
                            *key_range
                        } else {
                            *value_range
                        };
                        for mem_name in mem_names {
                            let mid = symbol_id("memory", &file.path, &mem_name);
                            if seen_ids.insert(mid.clone()) {
                                let mut metadata = BTreeMap::new();
                                metadata.insert(
                                    "declaration".to_string(),
                                    json!(if mem_key_cap.is_some() {
                                        format!("{mem_name}:{value}")
                                    } else {
                                        value.clone()
                                    }),
                                );
                                symbols.push(ProjectSymbol {
                                    symbol_id: mid,
                                    kind: "memory".to_string(),
                                    name: mem_name,
                                    path: file.path.clone(),
                                    section: Some(sec.clone()),
                                    range: Some(range),
                                    metadata,
                                });
                            }
                        }
                    }
                    if matches!(
                        key_l.as_str(),
                        "tags" | "temporarilyaddtags" | "globallyaddtags" | "addglobalteamtags"
                    ) {
                        for tag in parse_tags(value) {
                            let tl = tag.to_lowercase();
                            if seen_tags_lower.insert(tl) {
                                let tid = symbol_id("tag", &file.path, &tag);
                                if seen_ids.insert(tid.clone()) {
                                    symbols.push(ProjectSymbol {
                                        symbol_id: tid,
                                        kind: "tag".to_string(),
                                        name: tag,
                                        path: file.path.clone(),
                                        section: Some(sec.clone()),
                                        range: Some(*value_range),
                                        metadata: BTreeMap::new(),
                                    });
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    symbols.sort_by(|a, b| a.symbol_id.cmp(&b.symbol_id));
    symbols
}

fn find_nearest_all_units_template(
    file_path: &str,
    config_by_key: &HashMap<String, &IndexedConfigFile>,
) -> Option<String> {
    if !file_path.to_ascii_lowercase().ends_with(".ini") {
        return None;
    }
    let mut dir = match file_path.rsplit_once('/') {
        Some((d, _)) => d.to_string(),
        None => String::new(),
    };
    loop {
        let candidate = if dir.is_empty() {
            "all-units.template".to_string()
        } else {
            format!("{dir}/all-units.template")
        };
        if let Some(found) = config_by_key.get(&path_key(&candidate)) {
            return Some(found.path.clone());
        }
        if dir.is_empty() {
            break;
        }
        dir = match dir.rsplit_once('/') {
            Some((parent, _)) => parent.to_string(),
            None => String::new(),
        };
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn extract_property_references(
    out: &mut Vec<ProjectReference>,
    counts: &mut HashMap<String, usize>,
    file_path: &str,
    section: &str,
    source_section: &str,
    key: &str,
    value: &str,
    raw_value: &str,
    value_range: ByteSpan,
    source_symbol_id: &str,
    asset_extensions: &HashSet<String>,
    consumer_path: Option<&str>,
    resource_load_path: Option<&str>,
    resource_namespace: Option<&'static str>,
) {
    let inheritance = (section == "core" && key == "copyFrom") || key == "@copyFromSection";
    if value.is_empty() || value == "IGNORE" || (!inheritance && value.eq_ignore_ascii_case("IGNORE")) {
        return;
    }
    let sec_l = section.to_ascii_lowercase();
    if sec_l.starts_with("comment_") || sec_l.starts_with("template_") {
        return;
    }
    let key_l = key.to_ascii_lowercase();
    if key.starts_with('@') && key_l != "@copyfromsection" {
        return;
    }
    if is_prose_key(&key_l) && !value.contains("%{") {
        return;
    }
    let base_path = resource_load_path.or(consumer_path).unwrap_or(file_path);

    let raw = raw_value.trim();
    let body = raw.strip_prefix("\"\"\"").and_then(|s| s.strip_suffix("\"\"\"")).map(str::trim).unwrap_or(raw);
    let precise = body == value;
    let start = value_range.start_byte + (body.as_ptr() as usize - raw.as_ptr() as usize);
    let token_range = |name: &str, offset: usize| {
        if precise && value.get(offset..offset + name.len()) == Some(name) {
            ByteSpan::new(start + offset, start + offset + name.len())
        } else {
            value_range
        }
    };
    let push_ref = |out: &mut Vec<ProjectReference>,
                    counts: &mut HashMap<String, usize>,
                    kind: &str,
                    target: String,
                    target_kind: &str,
                    external: bool,
                    ns: Option<&'static str>| {
        let ref_id = next_reference_id(counts, source_symbol_id, kind, file_path, &target);
        out.push(ProjectReference {
            reference_id: ref_id,
            kind: kind.to_string(),
            source_symbol_id: source_symbol_id.to_string(),
            path: file_path.to_string(),
            property_key: Some(key.to_string()),
            consumer_path: consumer_path.map(str::to_string),
            section: Some(section.to_string()),
            source_section: Some(source_section.to_string()),
            value_range: Some(value_range),
            indirect: (!precise).then_some(true),
            effective: None,
            target,
            target_kind: Some(target_kind.to_string()),
            range: Some(value_range),
            external,
            external_namespace: ns.map(str::to_string),
            resolved_symbol_ids: Vec::new(),
        });
    };

    // 1. copyFrom 文件继承 / @copyFromSection / 节内 copyFrom
    if key == "copyFrom" && section == "core" {
        if consumer_path.is_some() {
            return;
        }
        for raw_part in value.split(',') {
            let trimmed = raw_part.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("NONE") {
                continue;
            }
            let from_root = trimmed
                .as_bytes()
                .get(..5)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"ROOT:"));
            let cleaned = if from_root { &trimmed[5..] } else { trimmed };
            let ns = external_namespace(cleaned).or_else(|| external_namespace(trimmed));
            let external = ns.is_some();
            let target = if external {
                cleaned
                    .strip_prefix("CORE:")
                    .or_else(|| cleaned.strip_prefix("core:"))
                    .or_else(|| cleaned.strip_prefix("SHARED:"))
                    .or_else(|| cleaned.strip_prefix("shared:"))
                    .unwrap_or(cleaned)
                    .to_string()
            } else {
                resolve_local_path(file_path, cleaned, from_root).unwrap_or_else(|| cleaned.to_string())
            };
            push_ref(out, counts, "fileInherits", target, "file", external, ns);
        }
        return;
    } else if key_l == "@copyfromsection" {
        for raw_part in value.split(',') {
            let trimmed = raw_part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (tk, target) = match section_entity(trimmed) {
                Some((kind, name)) => (kind, name.to_string()),
                None => ("section", trimmed.to_string()),
            };
            push_ref(out, counts, "sectionInherits", target, tk, false, None);
        }
        return;
    } else if key_l == "copyfrom" {
        if let Some((kind, _)) = section_entity(section) {
            if matches!(kind, "turret" | "leg" | "arm") {
                let target = clean_reference_target(value);
                if !target.is_empty() {
                    push_ref(out, counts, "sectionInherits", target, kind, false, None);
                }
            }
        }
    }

    // 2. 实体引用（action / turret / attachment / projectile / effect / animation / decal）
    if matches!(
        key_l.as_str(),
        "alsotriggeraction" | "alsoqueueaction" | "takeresources_triggeractionforeach"
    ) {
        for (offset, raw_target) in split_top_level(value, ",") {
            let name = raw_target.trim().split('(').next().unwrap_or("").trim();
            if !name.is_empty() && !name.eq_ignore_ascii_case("NONE") {
                push_ref(out, counts, "entityRef", name.to_string(), "action", false, None);
                out.last_mut().unwrap().range = Some(token_range(name, offset + raw_target.find(name).unwrap()));
            }
        }
    }
    if key_l == "fireturretxatground" {
        let name = value.trim();
        if !name.is_empty() && !name.eq_ignore_ascii_case("NONE") {
            push_ref(out, counts, "entityRef", name.to_string(), "turret", false, None);
        }
    }
    if key_l == "attachments_onlyonslots" {
        for raw_target in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let target = clean_reference_target(raw_target);
            if !target.is_empty() {
                let ns = external_namespace(raw_target);
                push_ref(out, counts, "entityRef", target, "attachment", ns.is_some(), ns);
            }
        }
    }
    if key_l == "projectile"
        || key_l.ends_with("_projectile")
        || key_l == "fireturretxatground_withprojectile"
    {
        let target = clean_reference_target(value);
        if !target.is_empty() {
            let ns = external_namespace(value);
            push_ref(out, counts, "entityRef", target, "projectile", ns.is_some(), ns);
        }
    }
    if matches!(key_l.as_str(), "attachedto" | "slaveto" | "linkdelaywithturret") {
        let target = clean_reference_target(value);
        if !target.is_empty() {
            let ns = external_namespace(value);
            push_ref(out, counts, "entityRef", target, "turret", ns.is_some(), ns);
        }
    }
    if key_l.contains("effect") {
        static EFFECT_NS_RE: OnceLock<Regex> = OnceLock::new();
        let eff_re = EFFECT_NS_RE.get_or_init(|| Regex::new(r"(?i)^(?:CUSTOM|CORE|SHARED):").unwrap());
        for raw_target in value.split(',') {
            if eff_re.is_match(raw_target.trim()) {
                let target = clean_reference_target(raw_target);
                if !target.is_empty() {
                    let ns = external_namespace(raw_target);
                    push_ref(out, counts, "entityRef", target, "effect", ns.is_some(), ns);
                }
            }
        }
    }
    if key_l.ends_with("playanimation")
        || key_l.ends_with("whenbuilding_playanimation")
        || key_l.ends_with("animationref")
    {
        let target = clean_reference_target(value);
        if !target.is_empty() {
            let ns = external_namespace(value);
            push_ref(out, counts, "entityRef", target, "animation", ns.is_some(), ns);
        }
    }
    if key_l.ends_with("decal") || key_l.ends_with("showguidedecal") {
        let target = clean_reference_target(value);
        if !target.is_empty() {
            let ns = external_namespace(value);
            push_ref(out, counts, "entityRef", target, "decal", ns.is_some(), ns);
        }
    }

    // 3. 单位引用（convertTo / spawnUnits / produceUnits / builtFrom_N_name / canBuild_* name 等）
    static UNIT_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let unit_key_re = UNIT_KEY_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:convertto|spawnunits?|produceunits?|builtfrom_\d+_name|oncreatespawnunitof|attachments_addnewunits)$").unwrap()
    });
    if key_l == "unitsspawnedondeath" || unit_key_re.is_match(key) || (key_l == "name" && sec_l.starts_with("canbuild_")) {
        static UNIT_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
        let prefix_re = UNIT_PREFIX_RE
            .get_or_init(|| Regex::new(r"(?i)^(?:unitref\s+)?(?:(?:CUSTOM|CORE|SHARED):)?").unwrap());
        for (offset, raw_target) in split_top_level(value, ",") {
            let trimmed = raw_target.trim_start();
            let body = prefix_re.replace(trimmed, "");
            let target = body.split(['*', '(']).next().unwrap_or("").trim();
            if target.is_empty() || target.eq_ignore_ascii_case("NONE") {
                continue;
            }
            let ns = external_namespace(&raw_target);
            push_ref(out, counts, "unitRef", target.to_string(), "unit", ns.is_some(), ns);
            let skip = raw_target.len() - body.len() + body.find(target).unwrap();
            out.last_mut().unwrap().range = Some(token_range(target, offset + skip));
        }
    }

    // 4. 素材引用（对非 overrideResourceLoadPath 任意属性检测有效扩展名素材路径）
    if key_l != "overrideresourceloadpath" {
        for asset_target in parse_asset_targets(value, asset_extensions) {
            let ns = asset_target
                .external_namespace
                .or_else(|| if !asset_target.from_root { resource_namespace } else { None });
            let target = if asset_target.external {
                asset_target.target
            } else {
                resolve_local_path(base_path, &asset_target.target, asset_target.from_root)
                    .unwrap_or(asset_target.target)
            };
            push_ref(
                out,
                counts,
                "assetUse",
                target,
                "asset",
                asset_target.external || ns.is_some(),
                ns,
            );
        }
    }

    // 5. Memory 读取/写入引用（完整支持 Unicode 变量名与 readUnitMemory）
    let mut mem_reads: Vec<String> = Vec::new();
    let mut mem_read_set: HashSet<String> = HashSet::new();
    if value.contains("memory.") {
        for cap in memory_read_re().captures_iter(value) {
            let name = cap[1].to_string();
            if mem_read_set.insert(name.clone()) {
                mem_reads.push(name);
            }
        }
    }
    let mut dyn_reads: Vec<String> = Vec::new();
    let mut dyn_read_set: HashSet<String> = HashSet::new();
    if value.to_ascii_lowercase().contains("readunitmemory") {
        for cap in dynamic_memory_read_re().captures_iter(value) {
            let name = cap[1].to_string();
            if !mem_read_set.contains(&name) && dyn_read_set.insert(name.clone()) {
                dyn_reads.push(name);
            }
        }
    }
    for target in mem_reads {
        push_ref(out, counts, "memoryRead", target, "memory", false, None);
    }
    for target in dyn_reads {
        push_ref(out, counts, "memoryRead", target, "memory", true, None);
    }
    if key_l.starts_with("setunitmemory") {
        for (_, assignment) in split_top_level(value, ",") {
            if let Some(cap) = memory_write_lhs_re().captures(&assignment) {
                push_ref(out, counts, "memoryWrite", cap[1].to_string(), "memory", false, None);
            }
        }
    }

    // 6. 标签引用（tagUse）
    for target in tag_targets(&key_l, value) {
        push_ref(out, counts, "tagUse", target, "tag", false, None);
    }

    // 7. 资源引用（resourceUse）
    for (offset, target) in resource_targets(&key_l, value) {
        let external = is_builtin_price_type(&target);
        let range = token_range(&target, offset);
        push_ref(out, counts, "resourceUse", target, "resource", external, None);
        out.last_mut().unwrap().range = Some(range);
    }
}

fn is_scoped_kind(kind: &str) -> bool {
    matches!(
        kind,
        "section"
            | "turret"
            | "projectile"
            | "action"
            | "effect"
            | "leg"
            | "arm"
            | "attachment"
            | "animation"
            | "decal"
            | "resource"
            | "memory"
    )
}

fn resolve_references(
    refs: &mut [ProjectReference],
    symbols: &[ProjectSymbol],
    effective_by_entry: &HashMap<String, EffectiveResult>,
) -> (Vec<ProjectReference>, Vec<(ProjectReference, Vec<String>)>) {
    let mut exact: HashMap<(String, String), Vec<&ProjectSymbol>> = HashMap::with_capacity(symbols.len() * 2);
    let mut folded: HashMap<(String, String), Vec<&ProjectSymbol>> = HashMap::with_capacity(symbols.len() * 2);
    for sym in symbols {
        if sym.kind == "unit" && sym.metadata.get("loadable") == Some(&Value::Bool(false)) {
            continue;
        }
        let primary = if sym.kind == "file" || sym.kind == "asset" {
            sym.path.as_str()
        } else {
            sym.name.as_str()
        };
        exact
            .entry((sym.kind.clone(), primary.to_string()))
            .or_default()
            .push(sym);
        folded
            .entry((sym.kind.clone(), primary.to_lowercase()))
            .or_default()
            .push(sym);
        if let Some(Value::Array(alts)) = sym.metadata.get("altNames") {
            for alt in alts {
                if let Some(a) = alt.as_str() {
                    exact
                        .entry((sym.kind.clone(), a.to_string()))
                        .or_default()
                        .push(sym);
                    folded
                        .entry((sym.kind.clone(), a.to_lowercase()))
                        .or_default()
                        .push(sym);
                }
            }
        }
    }

    let mut active_global_resources: HashSet<(String, String)> = HashSet::new();
    let mut section_scopes: HashMap<String, HashSet<(String, String)>> = HashMap::new();
    let mut entity_scopes: HashMap<String, HashSet<(String, String)>> = HashMap::new();
    let mut memory_scopes: HashMap<String, HashSet<(String, String)>> = HashMap::new();

    for (entry, eff) in effective_by_entry {
        let mut sec_set: HashSet<(String, String)> = HashSet::with_capacity(eff.sections.len());
        for s in &eff.sections {
            sec_set.insert((s.path.clone(), s.name.clone()));
        }
        section_scopes.insert(entry.clone(), sec_set);

        let mut nonempty: HashSet<&str> = HashSet::new();
        let mut mem_set: HashSet<(String, String)> = HashSet::new();
        for prop in &eff.properties {
            if !prop.key.starts_with('@') {
                nonempty.insert(prop.section.as_str());
            }
            if prop.key.eq_ignore_ascii_case("defineunitmemory") {
                for name in parse_memory_declarations(&prop.value) {
                    mem_set.insert((prop.source_path.clone(), name.to_lowercase()));
                }
            } else if let Some(cap) = memory_key_re().captures(prop.key.trim()) {
                let name = cap[1].trim();
                if !name.is_empty() {
                    mem_set.insert((prop.source_path.clone(), name.to_lowercase()));
                }
            }
        }
        memory_scopes.insert(entry.clone(), mem_set);

        let mut active_secs: HashSet<(String, String)> = HashSet::new();
        for s in &eff.sections {
            if !nonempty.contains(s.name.as_str()) {
                continue;
            }
            active_secs.insert((s.path.clone(), s.name.clone()));
            if s.name.starts_with("global_resource_") {
                active_global_resources.insert((s.path.clone(), s.name.clone()));
            }
        }
        entity_scopes.insert(entry.clone(), active_secs);
    }

    let mut case_mismatches = Vec::new();
    let mut resource_scope_failures = Vec::new();
    for r in refs.iter_mut() {
        r.resolved_symbol_ids.clear();
        if (r.external && r.kind != "memoryRead") || r.target_kind.is_none() {
            continue;
        }
        let tk = r.target_kind.as_deref().unwrap_or("");
        let entry = path_key(r.consumer_path.as_deref().unwrap_or(&r.path));
        let has_eff = effective_by_entry.contains_key(&entry);
        let exact_matches = exact.get(&(tk.to_string(), r.target.clone()));
        let folded_matches = folded.get(&(tk.to_string(), r.target.to_lowercase()));
        let primary_matches = exact_matches.or(folded_matches);

        let in_scope = |sym: &ProjectSymbol| -> bool {
            if !is_scoped_kind(&sym.kind) || (r.kind == "memoryRead" && r.external) {
                return true;
            }
            if sym.metadata.get("implicit") == Some(&Value::Bool(true)) {
                return path_key(&sym.path) == entry;
            }
            if r.kind == "resourceUse" {
                if let Some(sec) = sym.section.as_deref() {
                    if sec.starts_with("global_resource_")
                        && active_global_resources.contains(&(sym.path.clone(), sec.to_string()))
                    {
                        return true;
                    }
                }
            }
            if !has_eff {
                return path_key(&sym.path) == path_key(&r.path);
            }
            if sym.kind == "memory" {
                return memory_scopes
                    .get(&entry)
                    .is_some_and(|m| m.contains(&(sym.path.clone(), sym.name.to_lowercase())));
            }
            let Some(sec) = sym.section.as_deref() else {
                return false;
            };
            let table = if r.kind == "sectionInherits" || sym.kind == "section" {
                &section_scopes
            } else {
                &entity_scopes
            };
            table
                .get(&entry)
                .is_some_and(|set| set.contains(&(sym.path.clone(), sec.to_string())))
        };

        let mut picked_ids: Vec<String> = Vec::new();
        let mut seen_sym: HashSet<&str> = HashSet::new();
        if let Some(list) = primary_matches {
            for s in list {
                if in_scope(s) && seen_sym.insert(s.symbol_id.as_str()) {
                    picked_ids.push(s.symbol_id.clone());
                }
            }
        }
        if picked_ids.is_empty() {
            if let Some(list) = folded_matches {
                for s in list {
                    if in_scope(s) && seen_sym.insert(s.symbol_id.as_str()) {
                        picked_ids.push(s.symbol_id.clone());
                    }
                }
            }
        }
        picked_ids.sort();
        let had_exact = exact_matches.is_some_and(|l| !l.is_empty());
        if !had_exact
            && r.effective != Some(false)
            && !picked_ids.is_empty()
            && matches!(tk, "file" | "asset")
            && r.property_key.as_deref() != Some("@all-units.template")
        {
            case_mismatches.push(r.clone());
        }
        r.resolved_symbol_ids = picked_ids;
        if r.kind == "resourceUse"
            && !r.external
            && r.resolved_symbol_ids.is_empty()
            && r.effective != Some(false)
        {
            resource_scope_failures.push((
                r.clone(),
                vec![r.consumer_path.clone().unwrap_or_else(|| r.path.clone())],
            ));
        }
    }
    (case_mismatches, resource_scope_failures)
}

fn validate_engine_conflicts(
    config: &ProjectConfig,
    config_files: &[IndexedConfigFile],
    effective_by_entry: &HashMap<String, EffectiveResult>,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut overrides: HashMap<String, Vec<(&str, &EffectiveProperty)>> = HashMap::new();
    for file in config_files {
        let eff = effective_by_entry.get(&path_key(&file.path));
        let strict = eff.is_some_and(|e| {
            e.properties
                .iter()
                .any(|p| p.section == "core" && p.key == "strictLevel" && p.value == "1")
        });
        let mut final_values: HashMap<(String, String), String> = HashMap::new();
        for node in &file.document.nodes {
            if let CstNode::Property {
                section, key, value, ..
            } = node
            {
                final_values.insert((section.clone().unwrap_or_default(), key.clone()), value.clone());
            }
        }
        let mut seen: HashMap<(String, String), (ByteSpan, String)> = HashMap::new();
        for node in &file.document.nodes {
            if let CstNode::Property {
                section,
                key,
                key_range,
                value,
                ..
            } = node
            {
                let sec_str = section.clone().unwrap_or_default();
                let ident = (sec_str.clone(), key.clone());
                if let Some((prev_range, prev_val)) = seen.get(&ident) {
                    let fatal = eff.is_some()
                        && (strict
                            || sec_str.starts_with("hiddenAction_")
                            || sec_str.starts_with("canBuild_"));
                    let sec_label = if sec_str.is_empty() { "全局" } else { sec_str.as_str() };
                    let mut inp = DiagnosticInput::new(
                        &config.project_id,
                        "RWMOD_DUPLICATE_KEY",
                        DiagnosticCategory::Syntax,
                        if fatal {
                            DiagnosticSeverity::Error
                        } else {
                            DiagnosticSeverity::Warning
                        },
                        format!("属性 [{sec_label}] {key} 重复，最后一次定义生效"),
                    );
                    inp.path = Some(file.path.clone());
                    inp.range = Some(*key_range);
                    inp.engine_fatal = fatal;
                    inp.details.insert("previousStartByte".to_string(), json!(prev_range.start_byte));
                    inp.details.insert("consumerPath".to_string(), json!(file.path));
                    inp.details.insert("section".to_string(), json!(sec_str));
                    inp.details.insert("key".to_string(), json!(key));
                    inp.details.insert("previousValue".to_string(), json!(prev_val));
                    inp.details.insert(
                        "effectiveValue".to_string(),
                        json!(final_values.get(&ident).cloned().unwrap_or_else(|| value.clone())),
                    );
                    inp.details.insert(
                        "suggestion".to_string(),
                        json!("核对末次定义，再清理被覆盖的同名键"),
                    );
                    diagnostics.push(create_diagnostic(inp));
                }
                seen.insert(ident, (*key_range, value.clone()));
            }
        }
        let Some(eff) = eff else { continue };
        validation::action_names(&config.project_id, eff, diagnostics);
        if let Some(p) = eff.properties.iter().find(|p| p.section == "core" && p.key == "overrideAndReplace" && !p.value.eq_ignore_ascii_case("NONE")) {
            for target in p.value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                overrides.entry(target.to_lowercase()).or_default().push((&file.path, p));
            }
        }
    }
    for (target, entries) in overrides.into_iter().filter(|(_, entries)| entries.len() > 1) {
        let paths: Vec<_> = entries.iter().map(|(path, _)| *path).collect();
        for (path, p) in entries {
            let mut d = DiagnosticInput::new(&config.project_id, "RWMOD_OVERRIDE_REPLACE_COLLISION",
                DiagnosticCategory::Compatibility, DiagnosticSeverity::Warning, format!("多个加载单位替换同一目标：{target}"));
            d.path = Some(p.source_path.clone());
            d.range = Some(p.range);
            d.details = BTreeMap::from([
                ("consumerPath".into(), json!(path)), ("section".into(), json!(p.section)),
                ("key".into(), json!(p.key)), ("target".into(), json!(target)), ("competingUnits".into(), json!(paths)),
            ]);
            diagnostics.push(create_diagnostic(d));
        }
    }
}

fn validate_properties_and_constraints(
    config: &ProjectConfig,
    effective_by_entry: &HashMap<String, EffectiveResult>,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let is_115 = config.target.primary.version == "1.15"
        && config.target.primary.channel.as_str() == "stable";

    let mut sorted_entries: Vec<&EffectiveResult> = effective_by_entry.values().collect();
    sorted_entries.sort_by(|a, b| cmp_en(&a.path, &b.path));

    for eff in sorted_entries {
        if !eff.loadable {
            continue;
        }
        let mut by_sec_key: HashMap<(String, String), &EffectiveProperty> =
            HashMap::with_capacity(eff.properties.len());
        for prop in &eff.properties {
            let sec_l = prop.section.to_ascii_lowercase();
            let key_l = prop.key.to_ascii_lowercase();
            by_sec_key.insert((sec_l.clone(), key_l.clone()), prop);

        }
        validation::validate(config,eff,&by_sec_key,is_115,diagnostics);

        // 1.15 单位必填属性与建筑占地偏移校验
        if is_115 {
            for &(req_sec, req_key) in REQUIRED_UNIT_PROPERTIES {
                let prop = by_sec_key.get(&(req_sec.to_string(), req_key.to_ascii_lowercase()));
                let missing = prop.is_none_or(|p| {
                    p.value.trim().is_empty()
                        || p.value.eq_ignore_ascii_case("IGNORE")
                        || (req_sec == "graphics" && req_key == "image" && p.value == "NONE")
                });
                if missing {
                    let mut inp = DiagnosticInput::new(
                        &config.project_id,
                        "RWMOD_REQUIRED_UNIT_PROPERTY",
                        DiagnosticCategory::Syntax,
                        DiagnosticSeverity::Error,
                        format!("原版 1.15 要求单位定义 [{req_sec}] {req_key}"),
                    );
                    inp.path = Some(eff.path.clone());
                    inp.engine_fatal = true;
                    inp.details.insert("consumerPath".to_string(), json!(eff.path));
                    inp.details.insert("section".to_string(), json!(req_sec));
                    inp.details.insert("key".to_string(), json!(req_key));
                    diagnostics.push(create_diagnostic(inp));
                }
            }

            if let Some(fp) = by_sec_key.get(&("core".to_string(), "footprint".to_string())) {
                if !fp.value.trim().is_empty() && !fp.value.eq_ignore_ascii_case("IGNORE") {
                    let bounds: Vec<Option<i64>> = fp
                        .value
                        .split(',')
                        .map(|s| s.trim().parse::<i64>().ok())
                        .collect();
                    if bounds.len() == 4 && bounds.iter().all(Option::is_some) {
                        let b = [
                            bounds[0].unwrap(),
                            bounds[1].unwrap(),
                            bounds[2].unwrap(),
                            bounds[3].unwrap(),
                        ];
                        for (axis, key, first, second) in [
                            ("X", "buildingToFootprintOffsetX", 0usize, 2usize),
                            ("Y", "buildingToFootprintOffsetY", 1usize, 3usize),
                        ] {
                            let offset = by_sec_key.get(&("core".to_string(), key.to_ascii_lowercase()));
                            let defaulted = offset.is_none_or(|p| {
                                p.value.trim().is_empty() || p.value.eq_ignore_ascii_case("IGNORE")
                            });
                            let actual: Option<f64> = if defaulted {
                                Some(10.0)
                            } else {
                                offset.and_then(|p| p.value.trim().parse::<f64>().ok())
                            };
                            let expected = (b[first] + b[second] + 1) * 10;
                            if let Some(act) = actual {
                                if (act - expected as f64).abs() > f64::EPSILON {
                                    let anchor = offset
                                        .copied()
                                        .filter(|p| p.source_path == eff.path)
                                        .or_else(|| (fp.source_path == eff.path).then_some(*fp));
                                    let mut inp = DiagnosticInput::new(
                                        &config.project_id,
                                        "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH",
                                        DiagnosticCategory::Compatibility,
                                        DiagnosticSeverity::Warning,
                                        format!(
                                            "[core] {key}{}:{act} 与 footprint:{} 的中心偏移不一致，预期 {expected}；可用 alignBuildingFootprint 修复",
                                            if defaulted { " 默认值" } else { "" },
                                            fp.value
                                        ),
                                    );
                                    inp.path = Some(eff.path.clone());
                                    if let Some(a) = anchor {
                                        inp.range = Some(a.range);
                                    }
                                    inp.details.insert("axis".to_string(), json!(axis));
                                    inp.details.insert("actual".to_string(), json!(act));
                                    inp.details.insert("defaulted".to_string(), json!(defaulted));
                                    inp.details.insert("expected".to_string(), json!(expected));
                                    inp.details.insert("footprint".to_string(), json!(fp.value));
                                    inp.details
                                        .insert("suggestedOperation".to_string(), json!("alignBuildingFootprint"));
                                    inp.details.insert("suggestedValue".to_string(), json!(expected));
                                    diagnostics.push(create_diagnostic(inp));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

fn declarations(config: &ProjectConfig, config_files: &[IndexedConfigFile], symbols: &[ProjectSymbol], inheritance_only: bool)
    -> (Vec<ProjectReference>, Vec<ProjectReference>, HashMap<String, usize>, HashSet<String>) {
    let config_by_key: HashMap<String, &IndexedConfigFile> = config_files
        .iter()
        .map(|f| (path_key(&f.path), f))
        .collect();
    let asset_extensions: HashSet<String> = config
        .asset_extensions
        .iter()
        .map(|e| e.to_ascii_lowercase())
        .collect();

    let mut raw_refs: Vec<ProjectReference> = Vec::with_capacity(config_files.len() * 16);
    let mut counts: HashMap<String, usize> = HashMap::new();

    for file in config_files {
        let file_sym_id = symbol_id("file", &file.path, &file.path);
        if let Some(tpl) = find_nearest_all_units_template(&file.path, &config_by_key) {
            let rid = next_reference_id(
                &mut counts,
                &file_sym_id,
                "fileInherits",
                &file.path,
                &tpl,
            );
            raw_refs.push(ProjectReference {
                reference_id: rid,
                kind: "fileInherits".to_string(),
                source_symbol_id: file_sym_id.clone(),
                path: file.path.clone(),
                property_key: Some("@all-units.template".to_string()),
                consumer_path: None,
                section: None,
                source_section: None,
                value_range: None,
                indirect: None,
                effective: None,
                target: tpl,
                target_kind: Some("file".to_string()),
                range: None,
                external: false,
                external_namespace: None,
                resolved_symbol_ids: Vec::new(),
            });
        }
        // 末次声明即使不产生本地引用，也会覆盖此前的整组父文件。
        let mut previous_copy_from = 0..0;
        for node in &file.document.nodes {
            if let CstNode::Property {
                raw_value,
                section: Some(sec),
                key,
                value,
                value_range,
                ..
            } = node
            {
                let copy_from = sec == "core" && key == "copyFrom";
                if inheritance_only && !copy_from {
                    continue;
                }
                let start = raw_refs.len();
                let src_sym = source_symbol_id_for(&file.path, sec);
                extract_property_references(
                    &mut raw_refs,
                    &mut counts,
                    &file.path,
                    sec,
                    sec,
                    key,
                    value,
                    raw_value,
                    *value_range,
                    &src_sym,
                    &asset_extensions,
                    None,
                    None,
                    None,
                );
                if copy_from {
                    for prior in &mut raw_refs[previous_copy_from] {
                        prior.effective = Some(false);
                    }
                    previous_copy_from = start..raw_refs.len();
                }
            }
        }
    }

    // 先解析文件继承引用，以展开每个可加载单位的有效继承
    let mut file_refs: Vec<ProjectReference> = raw_refs
        .iter()
        .filter(|r| r.kind == "fileInherits" && (!inheritance_only || r.effective != Some(false)))
        .cloned()
        .collect();
    let empty_eff = HashMap::new();
    let _ = resolve_references(&mut file_refs, symbols, &empty_eff);

    (raw_refs, file_refs, counts, asset_extensions)
}

pub fn file_inheritance(config: &ProjectConfig, files: &[IndexedConfigFile]) -> Vec<ProjectReference> {
    declarations(config, files, &build_symbols(files, &[]), true).1
}

pub fn analyze_project(
    config: &ProjectConfig,
    config_files: &[IndexedConfigFile],
    assets: &[IndexedAsset],
    include_orphan_asset_diagnostics: bool,
) -> AnalysisResult {
    let mut symbols = build_symbols(config_files, assets);
    let mut symbol_index_by_id: HashMap<String, usize> = HashMap::with_capacity(symbols.len() * 2);
    let mut tag_names_lower: HashSet<String> = HashSet::new();
    for (i, s) in symbols.iter().enumerate() {
        symbol_index_by_id.insert(s.symbol_id.clone(), i);
        if s.kind == "tag" {
            tag_names_lower.insert(s.name.to_lowercase());
        }
    }

    let (raw_refs, file_refs, mut counts, asset_extensions) = declarations(config, config_files, &symbols, false);

    let eff_index = EffectiveIndex {
        config,
        config_files,
        references: &file_refs,
    };
    let eff_lookups = EffectiveLookups::build(&eff_index);

    // 并行展开所有可加载单位的有效继承与静态宏
    let loadable_files: Vec<&IndexedConfigFile> = config_files
        .iter()
        .filter(|f| is_loadable_entry(f))
        .collect();
    let eff_results: Vec<Option<EffectiveResult>> = if loadable_files.len() >= 16 {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(loadable_files.len())
            .min(16);
        let next = std::sync::atomic::AtomicUsize::new(0);
        let slots: Vec<std::sync::Mutex<Option<EffectiveResult>>> = (0..loadable_files.len())
            .map(|_| std::sync::Mutex::new(None))
            .collect();
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if i >= loadable_files.len() {
                        break;
                    }
                    if let Ok(eff) =
                        resolve_effective(&eff_index, &eff_lookups, &loadable_files[i].path, None)
                    {
                        *slots[i].lock().unwrap() = Some(eff);
                    }
                });
            }
        });
        slots
            .into_iter()
            .map(|m| m.into_inner().unwrap())
            .collect()
    } else {
        loadable_files
            .iter()
            .map(|f| resolve_effective(&eff_index, &eff_lookups, &f.path, None).ok())
            .collect()
    };

    let mut effective_by_entry: HashMap<String, EffectiveResult> =
        HashMap::with_capacity(loadable_files.len());
    for (file, eff_opt) in loadable_files.into_iter().zip(eff_results) {
        if let Some(eff) = eff_opt {
            // 更新单位 loadable 符号与 altNames
            let mut core_name: Option<&EffectiveProperty> = None;
            let mut alt_names_prop: Option<&EffectiveProperty> = None;
            for prop in &eff.properties {
                if prop.section.eq_ignore_ascii_case("core") {
                    if prop.key.eq_ignore_ascii_case("name") {
                        core_name = Some(prop);
                    } else if prop.key.eq_ignore_ascii_case("altNames") {
                        alt_names_prop = Some(prop);
                    }
                }
            }
            if let Some(name_prop) = core_name {
                let uid = symbol_id("unit", &file.path, &name_prop.value);
                let alt_names: Vec<String> = alt_names_prop
                    .map(|p| {
                        p.value
                            .split(',')
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NONE"))
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let mut metadata = symbol_index_by_id.get(&uid)
                    .map(|&idx| symbols[idx].metadata.clone()).unwrap_or_default();
                metadata.insert("loadable".to_string(), json!(true));
                metadata.insert("altNames".to_string(), json!(alt_names));
                metadata.insert("sourcePath".to_string(), json!(name_prop.source_path));
                let sym = ProjectSymbol {
                    symbol_id: uid.clone(),
                    kind: "unit".to_string(),
                    name: name_prop.value.clone(),
                    path: file.path.clone(),
                    section: Some("core".to_string()),
                    range: if name_prop.source_path == file.path {
                        Some(name_prop.range)
                    } else {
                        None
                    },
                    metadata,
                };
                if let Some(&idx) = symbol_index_by_id.get(&uid) {
                    symbols[idx] = sym;
                } else {
                    symbol_index_by_id.insert(uid, symbols.len());
                    symbols.push(sym);
                }
            }

            // 为不含显式 turret_ / projectile_ 节的可加载单位合成隐式默认符号 "1"
            for kind in ["turret", "projectile"] {
                let prefix = format!("{kind}_");
                let has_explicit = eff
                    .properties
                    .iter()
                    .any(|p| p.section.starts_with(&prefix) && !p.key.starts_with('@'));
                if !has_explicit {
                    let implicit_id = symbol_id(kind, &file.path, "@implicit:1");
                    if !symbol_index_by_id.contains_key(&implicit_id) {
                        let mut metadata = BTreeMap::new();
                        metadata.insert("implicit".to_string(), json!(true));
                        symbol_index_by_id.insert(implicit_id.clone(), symbols.len());
                        symbols.push(ProjectSymbol {
                            symbol_id: implicit_id,
                            kind: kind.to_string(),
                            name: "1".to_string(),
                            path: file.path.clone(),
                            section: None,
                            range: None,
                            metadata,
                        });
                    }
                }
            }

            // 收集有效继承链中的 tag
            for prop in &eff.properties {
                let kl = prop.key.to_ascii_lowercase();
                if matches!(
                    kl.as_str(),
                    "tags" | "temporarilyaddtags" | "globallyaddtags" | "addglobalteamtags"
                ) {
                    for tag in parse_tags(&prop.value) {
                        let tl = tag.to_lowercase();
                        if tag_names_lower.insert(tl) {
                            let tid = symbol_id("tag", &prop.source_path, &tag);
                            symbol_index_by_id.insert(tid.clone(), symbols.len());
                            symbols.push(ProjectSymbol {
                                symbol_id: tid,
                                kind: "tag".to_string(),
                                name: tag,
                                path: prop.source_path.clone(),
                                section: Some(prop.source_section.clone()),
                                range: Some(prop.range),
                                metadata: BTreeMap::new(),
                            });
                        }
                    }
                }
            }

            effective_by_entry.insert(path_key(&file.path), eff);
        }
    }

    // 按稳定顺序遍历有效单位，提取消费者作用域引用
    let mut eff_entries: Vec<&EffectiveResult> = effective_by_entry.values().collect();
    eff_entries.sort_by(|a, b| cmp_en(&a.path, &b.path));

    let mut references = Vec::new();
    for mut r in file_refs {
        if r.effective == Some(false) || r.external || !r.resolved_symbol_ids.is_empty() {
            references.push(r);
            continue;
        }
        let mut used = false;
        for eff in &eff_entries {
            if eff.inheritance_order.contains(&r.path) {
                used = true;
                let mut scoped = r.clone();
                scoped.consumer_path = Some(eff.path.clone());
                scoped.reference_id = make_stable_id("reference", &json!({"original": r.reference_id, "consumerPath": eff.path}));
                references.push(scoped);
            }
        }
        if !used {
            r.effective = Some(false);
            references.push(r);
        }
    }
    for eff in &eff_entries {
        let mut resource_load_path = eff.path.clone();
        let mut resource_namespace: Option<&'static str> = None;
        if let Some(ov) = eff
            .properties
            .iter()
            .find(|p| p.section.eq_ignore_ascii_case("core") && p.key.eq_ignore_ascii_case("overrideResourceLoadPath"))
        {
            resource_namespace = external_namespace(&ov.value);
            let stripped = ov
                .value
                .strip_prefix("ROOT:")
                .or_else(|| ov.value.strip_prefix("root:"))
                .or_else(|| ov.value.strip_prefix("CORE:"))
                .or_else(|| ov.value.strip_prefix("core:"))
                .or_else(|| ov.value.strip_prefix("SHARED:"))
                .or_else(|| ov.value.strip_prefix("shared:"))
                .unwrap_or(&ov.value);
            let from_root = stripped.len() != ov.value.len();
            if let Some(p) = resolve_local_path(&eff.path, stripped, from_root) {
                resource_load_path = p;
            }
        }
        for prop in &eff.properties {
            if prop.value == "IGNORE" {
                continue;
            }
            let src_sym = source_symbol_id_for(&prop.source_path, &prop.source_section);
            extract_property_references(
                &mut references,
                &mut counts,
                &prop.source_path,
                &prop.section,
                &prop.source_section,
                &prop.key,
                &prop.value,
                &prop.raw_value,
                prop.range,
                &src_sym,
                &asset_extensions,
                Some(&eff.path),
                Some(&resource_load_path),
                resource_namespace,
            );
        }
    }

    // 保留未生效的声明用于源文件导航，不参与消费者诊断
    let effective_sources: HashSet<(String, Option<usize>, String, String)> = references
        .iter()
        .map(|r| {
            (
                r.path.clone(),
                r.value_range.map(|vr| vr.start_byte),
                r.kind.clone(),
                r.target_kind.clone().unwrap_or_default(),
            )
        })
        .collect();
    for mut r in raw_refs {
        if r.kind == "fileInherits" {
            continue;
        }
        let k = (
            r.path.clone(),
            r.value_range.map(|vr| vr.start_byte),
            r.kind.clone(),
            r.target_kind.clone().unwrap_or_default(),
        );
        if !effective_sources.contains(&k) {
            r.effective = Some(false);
            references.push(r);
        }
    }

    // 解析全量引用
    let (case_mismatches, resource_scope_failures) =
        resolve_references(&mut references, &symbols, &effective_by_entry);

    let mut diagnostics: Vec<Diagnostic> = Vec::new();
    for eff in &eff_entries {
        diagnostics.extend(eff.diagnostics.iter().cloned());
    }
    validate_engine_conflicts(config, config_files, &effective_by_entry, &mut diagnostics);
    validate_properties_and_constraints(config, &effective_by_entry, &mut diagnostics);

    // 高频逻辑/动态重复上界/全局范围扫描风险与静态工程建议
    for eff in &eff_entries {
        diagnostics.extend(crate::tutorial_risks::detect_property_risk_diagnostics(
            &config.project_id,
            &eff.path,
            &eff.properties,
        ));
    }
    if config.target.primary.version == "1.15" && config.target.primary.channel.as_str() == "stable" {
    diagnostics.extend(crate::static_advice::collect_static_advice(
        &config.project_id,
        &eff_entries,
        assets,
        &symbols,
        &references,
    ));
    }

    // 未解析引用与大小写不一致诊断
    for r in &references {
        if r.external || r.effective == Some(false) || !r.resolved_symbol_ids.is_empty() {
            continue;
        }
        if matches!(
            r.kind.as_str(),
            "fileInherits" | "sectionInherits" | "entityRef" | "assetUse" | "memoryRead" | "memoryWrite"
        ) {
            let mut inp = DiagnosticInput::new(
                &config.project_id,
                if r.kind == "assetUse" {
                    "RWMOD_ASSET_MISSING"
                } else {
                    "RWMOD_REFERENCE_UNKNOWN"
                },
                if r.kind == "assetUse" {
                    DiagnosticCategory::Asset
                } else {
                    DiagnosticCategory::Reference
                },
                DiagnosticSeverity::Error,
                format!(
                    "无法解析{}：{}",
                    if r.kind == "assetUse" { "素材" } else { "引用" },
                    r.target
                ),
            );
            inp.path = Some(r.path.clone());
            inp.range = r.range;
            inp.engine_fatal = r.kind == "fileInherits"
                || (r.kind == "assetUse" && r.consumer_path.is_some());
            inp.details.insert("referenceKind".to_string(), json!(r.kind));
            inp.details.insert("target".to_string(), json!(r.target));
            inp.details.insert(
                "consumerPath".to_string(),
                json!(r.consumer_path.as_deref().unwrap_or(&r.path)),
            );
            inp.details.insert("section".to_string(), json!(r.section.as_deref().unwrap_or("")));
            inp.details.insert("key".to_string(), json!(r.property_key.as_deref().unwrap_or("")));
            diagnostics.push(create_diagnostic(inp));
        }
    }
    for (r, entry_paths) in &resource_scope_failures {
        let mut inp = DiagnosticInput::new(
            &config.project_id,
            "RWMOD_RESOURCE_UNKNOWN",
            DiagnosticCategory::Reference,
            DiagnosticSeverity::Error,
            format!("资源未在单位的有效继承链中定义：{}", r.target),
        );
        inp.path = Some(r.path.clone());
        inp.range = r.range;
        inp.engine_fatal = true;
        inp.details.insert("referenceKind".to_string(), json!(r.kind));
        inp.details.insert("target".to_string(), json!(r.target));
        inp.details.insert("entryPaths".to_string(), json!(entry_paths));
        inp.details.insert(
            "consumerPath".to_string(),
            json!(r.consumer_path.as_deref().unwrap_or(&r.path)),
        );
        inp.details.insert("section".to_string(), json!(r.section.as_deref().unwrap_or("")));
        inp.details.insert("key".to_string(), json!(r.property_key.as_deref().unwrap_or("")));
        diagnostics.push(create_diagnostic(inp));
    }
    for r in &case_mismatches {
        let mut inp = DiagnosticInput::new(
            &config.project_id,
            "RWMOD_PATH_CASE_MISMATCH",
            DiagnosticCategory::Compatibility,
            DiagnosticSeverity::Warning,
            format!("引用大小写与磁盘条目不一致：{}", r.target),
        );
        inp.path = Some(r.path.clone());
        inp.range = r.range;
        diagnostics.push(create_diagnostic(inp));
    }

    // 孤立素材诊断（自动排除与同目录 .tmx 配对的地图缩略图 *_map.png）
    validation::cycles(&config.project_id, &references, &mut diagnostics);
    if include_orphan_asset_diagnostics {
        let mut used_assets: HashSet<&str> = HashSet::new();
        for r in &references {
            if r.kind == "assetUse" && r.effective != Some(false) {
                for id in &r.resolved_symbol_ids {
                    used_assets.insert(id.as_str());
                }
            }
        }
        let asset_by_path: HashMap<&str, &IndexedAsset> =
            assets.iter().map(|a| (a.path.as_str(), a)).collect();
        for s in &symbols {
            if s.kind == "asset" && !used_assets.contains(s.symbol_id.as_str()) {
                if asset_by_path
                    .get(s.path.as_str())
                    .is_some_and(|a| is_map_thumbnail_paired_with_tmx(a))
                {
                    continue;
                }
                let mut inp = DiagnosticInput::new(
                    &config.project_id,
                    "RWMOD_ASSET_ORPHAN",
                    DiagnosticCategory::Asset,
                    DiagnosticSeverity::Info,
                    format!("素材未被任何配置引用：{}", s.path),
                );
                inp.path = Some(s.path.clone());
                diagnostics.push(create_diagnostic(inp));
            }
        }
    }

    diagnostics.sort_by(|a, b| cmp_en(&a.diagnostic_id, &b.diagnostic_id));

    AnalysisResult {
        symbols,
        references,
        diagnostics,
        effective_by_entry,
    }
}

#[cfg(test)]
mod inheritance_tests {
    use super::*;

    fn file(path: &str, source: &str) -> IndexedConfigFile {
        IndexedConfigFile {
            path: path.into(),
            absolute_path: path.into(),
            size: source.len(),
            content_hash: rwmod_schema::sha256_bytes(source.as_bytes()),
            document: rwmod_parser::parse_rwmod(source.as_bytes()),
        }
    }

    #[test]
    fn only_last_copy_from_controls_inheritance_and_diagnostics() {
        let config = crate::config::create_default_project_config("inheritance");
        for last in [
            "IGNORE",
            "",
            "CORE:other.template",
            "missing.template",
            "ignore",
        ] {
            let source = format!("[core]\nname:A\ncopyFrom:unit.ini,old.template,base.template\n[core]\ncopyFrom:{last}");
            let files = [
                file("unit.ini", &source),
                file("base.template", "[core]\nmaxHp:100"),
            ];
            let analysis = analyze_project(&config, &files, &[], false);
            let effective = &analysis.effective_by_entry["unit.ini"];
            assert_eq!(effective.inheritance_order, ["unit.ini"]);
            assert!(!effective.properties.iter().any(|p| p.key == "maxHp"));
            assert_eq!(
                analysis
                    .references
                    .iter()
                    .filter(|r| r.kind == "fileInherits" && r.effective == Some(false))
                    .count(),
                3
            );
            assert!(!analysis
                .diagnostics
                .iter()
                .any(|d| d.code == "RWMOD_INHERITANCE_CYCLE"));
            let unknown: Vec<_> = analysis
                .diagnostics
                .iter()
                .filter(|d| d.code == "RWMOD_REFERENCE_UNKNOWN")
                .collect();
            if matches!(last, "missing.template" | "ignore") {
                assert_eq!(unknown.len(), 1);
                assert_eq!(unknown[0].details["target"], last);
                assert_eq!(unknown[0].engine_fatal, Some(true));
            } else {
                assert!(unknown.is_empty());
            }
            assert!(file_inheritance(&config, &files)
                .iter()
                .all(|r| r.external || r.target == last));
        }
    }

    #[test]
    fn section_inheritance_skips_ignore_and_requires_a_copyable_key() {
        let config = crate::config::create_default_project_config("inheritance");
        let files = [file(
            "unit.ini",
            concat!(
                "[core]\nname:A\n[action_a]\n@copyFromSection:IGNORE\n",
                "[action_b]\n@copyFromSection:template_empty\n[template_empty]\nx:IGNORE\n",
                "[action_c]\n@copyFromSection:template_ok\n[template_ok]\nx:IGNORE\ny:1",
            ),
        )];
        let analysis = analyze_project(&config, &files, &[], false);
        let unknown: Vec<_> = analysis
            .diagnostics
            .iter()
            .filter(|d| d.code == "RWMOD_REFERENCE_UNKNOWN")
            .collect();
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown[0].details["target"], "template_empty");
        assert_eq!(unknown[0].engine_fatal, Some(true));
        let effective = &analysis.effective_by_entry["unit.ini"];
        assert!(effective
            .properties
            .iter()
            .any(|p| p.section == "action_c" && p.key == "y" && p.value == "1"));
        assert!(!effective
            .properties
            .iter()
            .any(|p| p.section == "action_c" && p.key == "x"));
    }
}
