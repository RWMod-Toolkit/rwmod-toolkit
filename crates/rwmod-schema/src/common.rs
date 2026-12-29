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

// ICU4X 按基本区、扩展区的码点排列汉字。只转换比较用的字符串，保留原文和字节位置。
fn han_key(text: &str) -> std::borrow::Cow<'_, str> {
    static MAP: std::sync::OnceLock<Vec<char>> = std::sync::OnceLock::new();
    if !text
        .chars()
        .any(|c| matches!(c, '\u{3400}'..='\u{9fff}' | '\u{20000}'..='\u{323af}'))
    {
        return text.into();
    }
    let map = MAP.get_or_init(|| {
        let mut order = Vec::with_capacity(97668);
        let mut chars = include_str!("han-order.txt")
            .chars()
            .filter(|c| !c.is_whitespace())
            .peekable();
        while let Some(first) = chars.next() {
            let last = if chars.next_if_eq(&'-').is_some() {
                chars.next().unwrap()
            } else {
                first
            };
            order.extend(first..=last);
        }
        let mut weights = order.clone();
        weights.sort_unstable_by_key(|c| (!('\u{4e00}'..='\u{9fff}').contains(c), *c));
        let mut map = vec!['\0'; 0x323b0];
        for (ch, weight) in order.into_iter().zip(weights) {
            map[ch as usize] = weight;
        }
        map
    });
    text.chars()
        .map(|c| {
            map.get(c as usize)
                .copied()
                .filter(|w| *w != '\0')
                .unwrap_or(c)
        })
        .collect::<String>()
        .into()
}

/// 按英文 ICU 比较对象键、节名和路径，保持项目哈希和引用分页顺序。
pub fn cmp_en(left: &str, right: &str) -> Ordering {
    if left == right {
        return Ordering::Equal;
    }
    static COLLATOR: std::sync::OnceLock<icu_collator::CollatorBorrowed<'static>> =
        std::sync::OnceLock::new();
    let collator = COLLATOR.get_or_init(|| {
        icu_collator::Collator::try_new(Default::default(), Default::default())
            .expect("内置 ICU 排序数据不可用")
    });
    if left.is_ascii() || right.is_ascii() {
        return collator.compare(left, right);
    }
    collator.compare(&han_key(left), &han_key(right))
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
        assert_eq!(cmp_en("行动_最后", "行动_初始"), Ordering::Less);
        assert_eq!(cmp_en("一", "𪛙"), Ordering::Less);
        assert_eq!(cmp_en("𪛙", "丁"), Ordering::Less);
    }
}
