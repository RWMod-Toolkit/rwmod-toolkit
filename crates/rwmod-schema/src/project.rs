//! 项目配置、诊断与仿真配置契约。

use crate::common::{validate_relative_path, ByteRange, SchemaError, SCHEMA_VERSION};
use crate::knowledge::GameVersion;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticCategory {
    Syntax,
    Type,
    Reference,
    Asset,
    Security,
    Compatibility,
    Probe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticSeverity {
    Info,
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub schema_version: String,
    pub diagnostic_id: String,
    pub project_id: String,
    pub code: String,
    pub category: DiagnosticCategory,
    pub severity: DiagnosticSeverity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_fatal: Option<bool>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<ByteRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spec_id: Option<String>,
    #[serde(default)]
    pub existing: bool,
    #[serde(default)]
    pub details: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SimulatorAiDifficulty {
    #[serde(rename = "very-easy")]
    VeryEasy,
    #[serde(rename = "easy")]
    Easy,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "hard")]
    Hard,
    #[serde(rename = "very-hard")]
    VeryHard,
    #[serde(rename = "impossible")]
    Impossible,
}

impl Default for SimulatorAiDifficulty {
    fn default() -> Self {
        Self::Impossible
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SimulatorModEntry {
    pub id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

fn default_map() -> String {
    "maps/skirmish/[p2]Small_Island (2p).tmx".to_string()
}

fn default_seed() -> i32 {
    1
}

fn default_log_quota() -> u64 {
    2_147_483_648
}

fn default_include() -> Vec<String> {
    vec!["**/*".to_string()]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SimulatorConfig {
    #[serde(default)]
    pub mods: Vec<SimulatorModEntry>,
    #[serde(default = "default_map")]
    pub default_map: String,
    #[serde(default = "default_seed")]
    pub seed: i32,
    #[serde(default)]
    pub no_nukes: bool,
    #[serde(default)]
    pub ai_difficulty: SimulatorAiDifficulty,
    #[serde(default = "default_log_quota")]
    pub log_quota_bytes: u64,
}

impl Default for SimulatorConfig {
    fn default() -> Self {
        Self {
            mods: Vec::new(),
            default_map: default_map(),
            seed: default_seed(),
            no_nukes: false,
            ai_difficulty: SimulatorAiDifficulty::Impossible,
            log_quota_bytes: default_log_quota(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectType {
    Mod,
    MapBundle,
    UnitLibrary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectTarget {
    pub primary: GameVersion,
    #[serde(default)]
    pub compatibility: Vec<GameVersion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectPermissions {
    pub write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectPacking {
    #[serde(default = "default_include")]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    pub fixed_timestamp: String,
    pub output_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectProbeConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_probe_timeout")]
    pub timeout_ms: u64,
    #[serde(default = "default_probe_max_bytes")]
    pub max_output_bytes: usize,
    #[serde(default)]
    pub allowed_environment: Vec<String>,
}

fn default_probe_timeout() -> u64 {
    30_000
}

fn default_probe_max_bytes() -> usize {
    1_048_576
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectConfig {
    pub schema_version: String,
    pub project_id: String,
    pub project_type: ProjectType,
    pub target: ProjectTarget,
    pub mod_root: String,
    pub config_extensions: Vec<String>,
    #[serde(default)]
    pub custom_extensions: Vec<String>,
    pub asset_extensions: Vec<String>,
    pub permissions: ProjectPermissions,
    #[serde(default)]
    pub simulator: SimulatorConfig,
    pub packing: ProjectPacking,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProjectProbeConfig>,
}

impl ProjectConfig {
    pub fn validate(&self) -> Result<(), SchemaError> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(SchemaError::Validation(format!(
                "不支持的 schemaVersion：{}",
                self.schema_version
            )));
        }
        if !is_valid_project_id(&self.project_id) {
            return Err(SchemaError::Validation(format!(
                "projectId 格式无效：{}",
                self.project_id
            )));
        }
        validate_relative_path(&self.mod_root)?;
        if !self.config_extensions.iter().any(|e| e == ".ini")
            || !self.config_extensions.iter().any(|e| e == ".template")
        {
            return Err(SchemaError::Validation(
                "configExtensions 必须包含 .ini 与 .template".to_string(),
            ));
        }
        let spreadsheets = [".xls", ".xlsx", ".xlsm", ".xlsb"];
        for ext in self
            .config_extensions
            .iter()
            .chain(self.custom_extensions.iter())
        {
            let lower = ext.to_ascii_lowercase();
            if spreadsheets.contains(&lower.as_str()) {
                return Err(SchemaError::Validation(format!(
                    "{ext} 只能作为知识语料，不能配置为 RWMod 项目源码扩展"
                )));
            }
        }
        if self.asset_extensions.is_empty() {
            return Err(SchemaError::Validation(
                "assetExtensions 不能为空".to_string(),
            ));
        }
        let mut seen_mods = HashSet::new();
        for entry in &self.simulator.mods {
            if !seen_mods.insert(&entry.id) {
                return Err(SchemaError::Validation(
                    "mods 不能包含重复模组 ID".to_string(),
                ));
            }
        }
        Ok(())
    }
}

pub fn is_valid_project_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
