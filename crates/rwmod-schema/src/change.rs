//! 受控变更操作（ChangeOperation）与变更计划（ChangePlan）契约。

use crate::project::Diagnostic;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

fn default_one() -> usize {
    1
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionProperty {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionInput {
    pub section: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_occurrence: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub properties: Option<Vec<SectionProperty>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChangeOperation {
    #[serde(rename_all = "camelCase")]
    ReplaceConfigFile {
        path: String,
        expected_hash: Option<String>,
        content: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateUnit {
        path: String,
        unit_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        template_path: Option<String>,
        properties: BTreeMap<String, String>,
    },
    #[serde(rename_all = "camelCase")]
    WriteTemplate { path: String, content: String },
    #[serde(rename_all = "camelCase")]
    DeleteConfigFile { path: String, expected_hash: String },
    #[serde(rename_all = "camelCase")]
    InlineDirectoryTemplate { path: String, expected_hash: String },
    #[serde(rename_all = "camelCase")]
    SetProperty {
        path: String,
        section: String,
        key: String,
        value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        section_occurrence: Option<usize>,
        #[serde(default = "default_one")]
        occurrence: usize,
    },
    #[serde(rename_all = "camelCase")]
    RemoveProperty {
        path: String,
        section: String,
        key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        section_occurrence: Option<usize>,
        #[serde(default = "default_one")]
        occurrence: usize,
    },
    #[serde(rename_all = "camelCase")]
    RemoveEmptySection { path: String, section: String },
    #[serde(rename_all = "camelCase")]
    RemoveSection {
        path: String,
        section: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        section_occurrence: Option<usize>,
        comments: String,
    },
    #[serde(rename_all = "camelCase")]
    CreateSection {
        path: String,
        #[serde(flatten)]
        input: SectionInput,
    },
    #[serde(rename_all = "camelCase")]
    RenameSection {
        path: String,
        section: String,
        new_section: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        section_occurrence: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    AlignBuildingFootprint { path: String },
    #[serde(rename_all = "camelCase")]
    RemoveInvalidLine {
        path: String,
        line: usize,
        expected_text: String,
    },
    #[serde(rename_all = "camelCase")]
    AddPackingExclude { pattern: String },
    EnableWritePermission,
    #[serde(rename_all = "camelCase")]
    ExtractSections {
        path: String,
        target_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_path: Option<String>,
        sections: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        header_comment: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    InsertComment {
        path: String,
        before_text: String,
        comment: String,
        #[serde(default = "default_one")]
        occurrence: usize,
    },
    #[serde(rename_all = "camelCase")]
    RenameEntity {
        entity: String,
        old_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        symbol_id: Option<String>,
        new_name: String,
        #[serde(default = "default_true")]
        update_references: bool,
    },
    #[serde(rename_all = "camelCase")]
    UpdateReferences {
        reference_type: String,
        old_target: String,
        new_target: String,
        #[serde(default)]
        paths: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    MoveAsset {
        from: String,
        to: String,
        #[serde(default = "default_true")]
        update_references: bool,
    },
    #[serde(rename_all = "camelCase")]
    ReplaceAsset {
        target: String,
        artifact: String,
        expected_hash: Option<String>,
        artifact_hash: String,
        bytes: usize,
        mime: String,
        overwrite: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        recipe: Option<BTreeMap<String, Value>>,
    },
    #[serde(rename_all = "camelCase")]
    MoveConfigFile {
        from: String,
        to: String,
        expected_hash: String,
        #[serde(default = "default_true")]
        update_references: bool,
    },
    #[serde(rename_all = "camelCase")]
    MigrateVersion {
        from_version: String,
        to_version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        to_channel: Option<String>,
        rules: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePlan {
    pub schema_version: String,
    pub plan_id: String,
    pub project_id: String,
    pub base_project_hash: String,
    pub plan_hash: String,
    pub created_at: String,
    pub intent: String,
    pub operations: Vec<ChangeOperation>,
    #[serde(default)]
    pub baseline_diagnostics: Vec<Diagnostic>,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}
