//! 无损 CST 节点、诊断问题与编辑请求类型。

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ParseEditError {
    #[error("{0}")]
    Message(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteSpan {
    pub start_byte: usize,
    pub end_byte: usize,
}

impl ByteSpan {
    #[inline]
    pub const fn new(start_byte: usize, end_byte: usize) -> Self {
        Self {
            start_byte,
            end_byte,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum LineEnding {
    #[serde(rename = "\r\n")]
    CrLf,
    #[serde(rename = "\n")]
    Lf,
    #[serde(rename = "\r")]
    Cr,
    #[serde(rename = "")]
    None,
}

impl LineEnding {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CrLf => "\r\n",
            Self::Lf => "\n",
            Self::Cr => "\r",
            Self::None => "",
        }
    }

    #[inline]
    pub const fn len(self) -> usize {
        match self {
            Self::CrLf => 2,
            Self::Lf | Self::Cr => 1,
            Self::None => 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseNode {
    pub range: ByteSpan,
    pub content_range: ByteSpan,
    pub line: usize,
    pub line_ending: LineEnding,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CstNode {
    #[serde(rename_all = "camelCase")]
    Blank {
        #[serde(flatten)]
        base: BaseNode,
    },
    #[serde(rename_all = "camelCase")]
    Comment {
        #[serde(flatten)]
        base: BaseNode,
        marker: char,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Section {
        #[serde(flatten)]
        base: BaseNode,
        name: String,
        name_range: ByteSpan,
    },
    #[serde(rename_all = "camelCase")]
    Property {
        #[serde(flatten)]
        base: BaseNode,
        #[serde(skip_serializing_if = "Option::is_none")]
        section: Option<String>,
        key: String,
        key_range: ByteSpan,
        separator: char,
        separator_range: ByteSpan,
        raw_value: String,
        value: String,
        raw_value_range: ByteSpan,
        value_range: ByteSpan,
    },
    #[serde(rename_all = "camelCase")]
    Raw {
        #[serde(flatten)]
        base: BaseNode,
        text: String,
    },
}

impl CstNode {
    #[inline]
    pub fn base(&self) -> &BaseNode {
        match self {
            Self::Blank { base }
            | Self::Comment { base, .. }
            | Self::Section { base, .. }
            | Self::Property { base, .. }
            | Self::Raw { base, .. } => base,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseIssue {
    pub code: &'static str,
    pub severity: &'static str,
    pub message: String,
    pub line: usize,
    pub range: ByteSpan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RwmodDocument {
    pub source: Vec<u8>,
    pub has_bom: bool,
    pub predominant_line_ending: LineEnding,
    pub nodes: Vec<CstNode>,
    pub issues: Vec<ParseIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEdit {
    pub range: ByteSpan,
    pub new_bytes: Vec<u8>,
}

impl TextEdit {
    pub fn new(range: ByteSpan, new_text: impl Into<Vec<u8>>) -> Self {
        Self {
            range,
            new_bytes: new_text.into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PropertySelector<'a> {
    pub section: &'a str,
    pub key: &'a str,
    pub occurrence: Option<usize>,
    pub section_occurrence: Option<usize>,
    pub case_sensitive: bool,
}

impl<'a> PropertySelector<'a> {
    pub fn new(section: &'a str, key: &'a str) -> Self {
        Self {
            section,
            key,
            occurrence: None,
            section_occurrence: None,
            case_sensitive: false,
        }
    }
}
