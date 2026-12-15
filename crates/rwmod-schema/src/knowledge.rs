//! 知识库事实、来源、证据、冲突与审核契约。

use crate::common::ByteRange;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GameChannel {
    Stable,
    Legacy,
    Beta,
}

impl GameChannel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Legacy => "legacy",
            Self::Beta => "beta",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameVersion {
    pub version: String,
    pub channel: GameChannel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactAliases {
    #[serde(default)]
    pub zh: Vec<String>,
    #[serde(default)]
    pub en: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactExamples {
    #[serde(default)]
    pub correct: Vec<String>,
    #[serde(default)]
    pub incorrect: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactSemantics {
    pub phase: String,
    #[serde(default)]
    pub conditions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactRelationship {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_spec_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactRecord {
    pub schema_version: String,
    pub spec_id: String,
    pub kind: String,
    pub original_identifier: String,
    pub aliases: FactAliases,
    pub applies_to: Vec<GameVersion>,
    #[serde(default)]
    pub section_patterns: Vec<String>,
    #[serde(default)]
    pub syntax_context: Vec<String>,
    pub value_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub examples: FactExamples,
    pub semantics: FactSemantics,
    #[serde(default)]
    pub relationships: Vec<FactRelationship>,
    pub status: String,
    pub source_ids: Vec<String>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub conflict_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_decision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub schema_version: String,
    pub source_id: String,
    pub kind: String,
    pub title: String,
    pub location: String,
    pub content_hash: String,
    pub license: String,
    pub redistribution: String,
    pub game_versions: Vec<GameVersion>,
    pub trust: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceLocator {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<ByteRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub json_pointer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceRecord {
    pub schema_version: String,
    pub evidence_id: String,
    pub fact_id: String,
    pub source_id: String,
    pub kind: String,
    pub claim: String,
    pub supports: bool,
    pub confidence: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    pub excerpt_hash: String,
    pub locator: EvidenceLocator,
    pub game_versions: Vec<GameVersion>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictRecord {
    pub schema_version: String,
    pub conflict_id: String,
    pub fact_id: String,
    pub left_evidence_id: String,
    pub right_evidence_id: String,
    pub direction: String,
    pub severity: String,
    pub status: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDecision {
    pub schema_version: String,
    pub decision_id: String,
    pub fact_id: String,
    pub decision: String,
    pub reviewer: String,
    pub decided_at: String,
    pub rationale: String,
    pub reviewed_input_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_evidence_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curated_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curated_value_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfirmationGateResult {
    pub allowed: bool,
    pub reasons: Vec<String>,
}

pub fn evaluate_confirmation_gate(
    fact: &FactRecord,
    evidence: &[EvidenceRecord],
    conflicts: &[ConflictRecord],
    decisions: &[ReviewDecision],
) -> ConfirmationGateResult {
    let linked: Vec<&EvidenceRecord> = evidence
        .iter()
        .filter(|e| e.fact_id == fact.spec_id && e.supports)
        .collect();
    let kinds: HashSet<&str> = linked.iter().map(|e| e.kind.as_str()).collect();
    let mut reasons = Vec::new();
    if !kinds.contains("semanticSource") {
        reasons.push("缺少语义来源证据".to_string());
    }
    if !linked.iter().any(|e| {
        e.kind == "symbolLocation"
            && e.locator.symbol.is_some()
            && e.locator.build_hash.is_some()
    }) {
        reasons.push("缺少带构建哈希的当前符号定位证据".to_string());
    }
    if !linked
        .iter()
        .any(|e| e.kind == "runtimeBehavior" && e.locator.build_hash.is_some())
    {
        reasons.push("缺少带构建哈希的运行行为证据".to_string());
    }
    if conflicts.iter().any(|c| {
        c.fact_id == fact.spec_id
            && c.direction == "bilateral"
            && c.severity == "hard"
            && c.status == "open"
    }) {
        reasons.push("存在未解决的双向硬冲突".to_string());
    }
    if !decisions
        .iter()
        .any(|d| d.fact_id == fact.spec_id && d.decision == "approve")
    {
        reasons.push("缺少人工批准决定".to_string());
    }
    ConfirmationGateResult {
        allowed: reasons.is_empty(),
        reasons,
    }
}
