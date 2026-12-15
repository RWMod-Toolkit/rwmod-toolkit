//! 稳定诊断构造器：与 `@rwmod/core` 的 `createDiagnostic` 生成逐字节一致的 `diagnosticId`。

use rwmod_parser::ByteSpan;
use rwmod_schema::{
    make_stable_id, ByteRange, Diagnostic, DiagnosticCategory, DiagnosticSeverity, SCHEMA_VERSION,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub struct DiagnosticInput<'a> {
    pub project_id: &'a str,
    pub code: &'a str,
    pub category: DiagnosticCategory,
    pub severity: DiagnosticSeverity,
    pub engine_fatal: bool,
    pub message: String,
    pub path: Option<String>,
    pub range: Option<ByteSpan>,
    pub spec_id: Option<String>,
    pub existing: bool,
    pub details: BTreeMap<String, Value>,
}

impl<'a> DiagnosticInput<'a> {
    pub fn new(
        project_id: &'a str,
        code: &'a str,
        category: DiagnosticCategory,
        severity: DiagnosticSeverity,
        message: impl Into<String>,
    ) -> Self {
        Self {
            project_id,
            code,
            category,
            severity,
            engine_fatal: false,
            message: message.into(),
            path: None,
            range: None,
            spec_id: None,
            existing: true,
            details: BTreeMap::new(),
        }
    }
}

pub fn create_diagnostic(input: DiagnosticInput<'_>) -> Diagnostic {
    let consumer_path = input
        .details
        .get("consumerPath")
        .cloned()
        .unwrap_or(Value::Null);
    let section = input.details.get("section").cloned().unwrap_or(Value::Null);
    let key = input.details.get("key").cloned().unwrap_or(Value::Null);
    let start_byte = input
        .range
        .map(|r| Value::from(r.start_byte))
        .unwrap_or(Value::Null);
    let end_byte = input
        .range
        .map(|r| Value::from(r.end_byte))
        .unwrap_or(Value::Null);

    let identity = json!({
        "projectId": input.project_id,
        "code": input.code,
        "path": input.path.as_deref().map(Value::from).unwrap_or(Value::Null),
        "consumerPath": consumer_path,
        "section": section,
        "key": key,
        "startByte": start_byte,
        "endByte": end_byte,
        "message": input.message,
    });

    Diagnostic {
        schema_version: SCHEMA_VERSION.to_string(),
        diagnostic_id: make_stable_id("diagnostic", &identity),
        project_id: input.project_id.to_string(),
        code: input.code.to_string(),
        category: input.category,
        severity: input.severity,
        engine_fatal: Some(input.engine_fatal),
        message: input.message,
        path: input.path,
        range: input.range.map(|r| ByteRange::bytes(r.start_byte, r.end_byte)),
        spec_id: input.spec_id,
        existing: input.existing,
        details: input.details,
    }
}
