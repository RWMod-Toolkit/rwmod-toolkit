//! 公共常量、字节区间、路径校验、规范 JSON（canonicalJson）和稳定 SHA-256 ID。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use thiserror::Error;

pub const SCHEMA_VERSION: &str = "1.0.0";

#[derive(Debug, Error)]
pub enum SchemaError {
    #[error("{0}")]
    Validation(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub start_byte: usize,
    pub end_byte: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_column: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<usize>,
}

impl ByteRange {
    pub fn bytes(start_byte: usize, end_byte: usize) -> Self {
        Self {
            start_byte,
            end_byte,
            start_line: None,
            start_column: None,
            end_line: None,
            end_column: None,
        }
    }
}

/// 匹配 JS `left.localeCompare(right, "en")` 在对象键与 ASCII/路径名上的确定性排序。
pub fn cmp_en(left: &str, right: &str) -> Ordering {
    // 第一轮：不区分大小写按基础字符顺序比较
    let mut l_chars = left.chars();
    let mut r_chars = right.chars();
    loop {
        match (l_chars.next(), r_chars.next()) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(lc), Some(rc)) => {
                let ll = lc.to_ascii_lowercase();
                let rl = rc.to_ascii_lowercase();
                if ll != rl {
                    return ll.cmp(&rl);
                }
            }
        }
    }
    // 第二轮：忽略大小写相同时，小写排在大写之前（符合 ICU "en" 默认 caseFirst=lower）
    for (lc, rc) in left.chars().zip(right.chars()) {
        if lc != rc {
            let l_upper = lc.is_uppercase();
            let r_upper = rc.is_uppercase();
            if l_upper != r_upper {
                return if l_upper { Ordering::Greater } else { Ordering::Less };
            }
            return lc.cmp(&rc);
        }
    }
    Ordering::Equal
}

/// 规范化 JSON 序列化：与 `@rwmod/schema` 的 `canonicalJson` 逐字节一致。
pub fn canonical_json(value: &Value) -> String {
    let mut buf = String::new();
    write_canonical_json(value, &mut buf);
    buf
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            // 与 JS JSON.stringify 数字格式对齐：去掉整数形式浮点尾部 `.0`
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 && f.abs() < (1i64 << 53) as f64 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    out.push_str(&n.to_string());
                }
            } else {
                out.push_str(&n.to_string());
            }
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()));
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(l, _), (r, _)| cmp_en(l, r));
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string()));
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn sha256_str(data: &str) -> String {
    sha256_bytes(data.as_bytes())
}

pub fn make_stable_id(namespace: &str, natural_key: &Value) -> String {
    let canonical = canonical_json(natural_key);
    let mut hasher = Sha256::new();
    hasher.update(namespace.as_bytes());
    hasher.update(b"\0");
    hasher.update(canonical.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("{namespace}:{}", &digest[..24])
}

pub fn validate_sha256(value: &str) -> Result<(), SchemaError> {
    if value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(())
    } else {
        Err(SchemaError::Validation(
            "必须是小写 SHA-256 十六进制字符串".to_string(),
        ))
    }
}

pub fn validate_relative_path(value: &str) -> Result<(), SchemaError> {
    if value.is_empty() || value.len() > 4096 {
        return Err(SchemaError::Validation("路径长度无效".to_string()));
    }
    if value.contains('\0') {
        return Err(SchemaError::Validation("路径不能包含空字符".to_string()));
    }
    let bytes = value.as_bytes();
    if bytes[0] == b'/' || bytes[0] == b'\\' {
        return Err(SchemaError::Validation("必须使用相对路径".to_string()));
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(SchemaError::Validation("必须使用相对路径".to_string()));
    }
    if value.replace('\\', "/").split('/').any(|p| p == "..") {
        return Err(SchemaError::Validation(
            "路径不能包含上级目录片段".to_string(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_json_is_key_order_independent() {
        let a = json!({"b": 1, "a": {"d": true, "c": null}});
        let b = json!({"a": {"c": null, "d": true}, "b": 1});
        assert_eq!(canonical_json(&a), canonical_json(&b));
        assert_eq!(
            canonical_json(&a),
            r#"{"a":{"c":null,"d":true},"b":1}"#
        );
        assert_eq!(
            make_stable_id("diagnostic", &a),
            make_stable_id("diagnostic", &b)
        );
    }

    #[test]
    fn cmp_en_matches_js_locale_en_case_order() {
        assert_eq!(cmp_en("a", "A"), Ordering::Less);
        assert_eq!(cmp_en("A", "b"), Ordering::Less);
        assert_eq!(cmp_en("baseProjectHash", "createdAt"), Ordering::Less);
    }
}
