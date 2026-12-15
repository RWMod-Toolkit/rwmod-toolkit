//! ProjectIndex、符号、引用与有效继承结果类型定义。

use crate::asset_visual::AssetVisualMetadata;
use rwmod_parser::{ByteSpan, RwmodDocument};
use rwmod_schema::{Diagnostic, ProjectConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct IndexedConfigFile {
    pub path: String,
    pub absolute_path: PathBuf,
    pub content_hash: String,
    pub size: usize,
    pub document: RwmodDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedAsset {
    pub path: String,
    pub absolute_path: String,
    pub content_hash: String,
    pub size: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visual: Option<AssetVisualMetadata>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSymbol {
    pub symbol_id: String,
    pub kind: String,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<ByteSpan>,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReference {
    pub reference_id: String,
    pub kind: String,
    pub source_symbol_id: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumer_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_range: Option<ByteSpan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indirect: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective: Option<bool>,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<ByteSpan>,
    pub external: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_namespace: Option<String>,
    pub resolved_symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverriddenValue {
    pub source_path: String,
    pub range: ByteSpan,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveProperty {
    pub section: String,
    pub key: String,
    pub value: String,
    pub source_path: String,
    pub source_section: String,
    pub source_key: String,
    pub raw_value: String,
    pub range: ByteSpan,
    pub overridden: Vec<OverriddenValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSectionDef {
    pub name: String,
    pub path: String,
    pub range: ByteSpan,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveResult {
    pub path: String,
    pub inheritance_order: Vec<String>,
    pub loadable: bool,
    pub sections: Vec<EffectiveSectionDef>,
    pub properties: Vec<EffectiveProperty>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone)]
pub struct ProjectIndex {
    pub config: ProjectConfig,
    pub config_path: PathBuf,
    pub root: PathBuf,
    pub project_hash: String,
    pub config_files: Vec<IndexedConfigFile>,
    pub assets: Vec<IndexedAsset>,
    pub symbols: Vec<ProjectSymbol>,
    pub references: Vec<ProjectReference>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Copy)]
pub struct ScanOptions {
    pub include_orphan_asset_diagnostics: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            include_orphan_asset_diagnostics: true,
        }
    }
}
