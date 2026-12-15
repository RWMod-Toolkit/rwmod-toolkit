//! rwmod-core 统一错误类型。

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    Message(String),
    #[error("项目启用了条件同步，请使用 Node 工具包准备、应用或恢复计划")]
    HooksUnsupported,
    #[error("文件或配置不存在：{0}")]
    NotFound(String),
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("JSON 错误：{0}")]
    Json(#[from] serde_json::Error),
    #[error("Schema 校验失败：{0}")]
    Schema(#[from] rwmod_schema::SchemaError),
    #[error("解析或编辑失败：{0}")]
    Parser(#[from] rwmod_parser::ParseEditError),
    #[error("知识库错误：{0}")]
    Kb(#[from] rwmod_kb::KbError),
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "ENOENT",
            Self::Io(_) => "RWMOD_IO_ERROR",
            Self::Json(_) => "RWMOD_JSON_ERROR",
            Self::Schema(_) => "RWMOD_SCHEMA_ERROR",
            Self::Parser(_) => "RWMOD_PARSE_ERROR",
            Self::Kb(_) => "RWMOD_KB_ERROR",
            Self::HooksUnsupported => "RWMOD_HOOK_UNSUPPORTED",
            Self::Message(_) => "RWMOD_CORE_ERROR",
        }
    }
}
