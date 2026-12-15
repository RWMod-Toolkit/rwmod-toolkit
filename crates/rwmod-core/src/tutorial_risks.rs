//! 高频逻辑、动态重复上界、全局范围扫描与脆弱单位状态字符串的静态风险诊断。

use crate::diagnostics::{create_diagnostic, DiagnosticInput};
use crate::types::EffectiveProperty;
use regex::Regex;
use rwmod_schema::{Diagnostic, DiagnosticCategory, DiagnosticSeverity};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::OnceLock;

fn numeric_or_sec_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?s?$").unwrap())
}

fn repeat_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(?:alsoTriggerActionRepeat|repeat)$").unwrap())
}

fn dynamic_len_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:\.size|\.length|length\s*\()").unwrap())
}

fn bound_fn_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:min|max|select|clamp)\s*\(").unwrap())
}

fn range_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:withinRange|searchDistance|includeUnitsWithinRange)$").unwrap())
}

fn fragile_state_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)substring\s*\([^\r\n]*str\s*\([^\r\n]*\)[^\r\n]*\)[^\r\n]*\[dead\]").unwrap())
}

pub fn detect_property_risk_diagnostics(
    project_id: &str,
    consumer_path: &str,
    properties: &[EffectiveProperty],
) -> Vec<Diagnostic> {
    let mut diagnostics = Vec::new();
    let allow_dense = properties.iter().any(|p| {
        p.section == "core"
            && p.key == "autoTriggerCooldownTime_allowDangerousHighCPU"
            && matches!(p.value.to_ascii_lowercase().as_str(), "true" | "1")
    });

    let mut add = |code: &str, prop: &EffectiveProperty, msg: &str| {
        let mut details = BTreeMap::new();
        details.insert("consumerPath".to_string(), json!(consumer_path));
        details.insert("section".to_string(), json!(prop.section));
        details.insert("key".to_string(), json!(prop.key));
        details.insert("rawValue".to_string(), json!(prop.value));
        details.insert("confidence".to_string(), json!("high"));
        details.insert("autoFix".to_string(), json!(false));
        let mut inp = DiagnosticInput::new(
            project_id,
            code,
            DiagnosticCategory::Type,
            DiagnosticSeverity::Warning,
            msg,
        );
        inp.path = Some(prop.source_path.clone());
        inp.range = Some(prop.range);
        inp.existing = false;
        inp.details = details;
        diagnostics.push(create_diagnostic(inp));
    };

    for prop in properties {
        let val = prop.value.as_str();
        if prop.section == "core"
            && (prop.key == "updateUnitMemoryRate"
                || (prop.key == "autoTriggerCooldownTime" && allow_dense))
            && numeric_or_sec_re().is_match(val)
        {
            if let Ok(num) = val.trim_end_matches('s').parse::<f64>() {
                if num == 0.0 {
                    let behavior = if prop.key == "autoTriggerCooldownTime" {
                        "自动行动触发后的冷却"
                    } else {
                        "自动 Memory 更新间隔"
                    };
                    add(
                        "RWMOD_HIGH_FREQUENCY_LOGIC",
                        prop,
                        &format!("{behavior}为零，建议核对每 Tick 的执行成本。"),
                    );
                }
            }
        }
        if repeat_key_re().is_match(&prop.key)
            && dynamic_len_re().is_match(val)
            && !bound_fn_re().is_match(val)
        {
            add(
                "RWMOD_DYNAMIC_REPEAT_BOUND",
                prop,
                "重复次数直接来自动态集合，建议给出显式上界并检查清理路径。",
            );
        }
        if range_key_re().is_match(&prop.key) && val.eq_ignore_ascii_case("Infinity") {
            add(
                "RWMOD_GLOBAL_RANGE_SCAN",
                prop,
                "Infinity 范围会退化为全局单位扫描，成本随世界对象数增长。",
            );
        }
        if fragile_state_re().is_match(val) {
            add(
                "RWMOD_FRAGILE_UNIT_STATE_STRING",
                prop,
                "通过单位显示字符串判断状态依赖非稳定格式，建议使用结构化单位状态。",
            );
        }
    }
    diagnostics
}
