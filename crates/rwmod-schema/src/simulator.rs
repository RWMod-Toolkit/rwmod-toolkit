//! 仿真会话协议与本机登记公共契约（仅客户端协议层；原版 1.15 Java 仿真引擎保持不动）。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const SIMULATOR_PROTOCOL_VERSION: &str = "1.1";
pub const SIMULATOR_GAME_VERSION: &str = "1.15";
pub const SIMULATOR_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const SIMULATOR_RUN_RECORD_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorArchiveEntry {
    pub source_path: String,
    pub source_hash: String,
    pub runtime_path: String,
    pub extracted_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorLocalConfig {
    pub schema_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub simulator_home: Option<String>,
    #[serde(default)]
    pub sources: BTreeMap<String, String>,
    #[serde(default)]
    pub projects: BTreeMap<String, String>,
    #[serde(default)]
    pub archives: BTreeMap<String, SimulatorArchiveEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorSessionRegistration {
    pub schema_version: String,
    pub session_id: String,
    pub token: String,
    pub pid: u32,
    pub host: String,
    pub port: u16,
    pub protocol_version: String,
    pub schema_hash: String,
    pub engine_build_hash: String,
    pub game_version: String,
    pub project_id: String,
    pub map: String,
    pub seed: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_nukes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_difficulty: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_state_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_source: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorWireRequest {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub token: String,
    pub protocol_version: String,
    pub schema_hash: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorWireResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}
