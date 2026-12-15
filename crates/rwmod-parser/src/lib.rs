//! 独立无损 RWMod CST 解析器与字节偏移精确编辑器。
//! 保持与 `@rwmod/parser` 逐字节一致的解析边界、行尾统计与编辑行为。

pub mod edit;
pub mod parser;
pub mod types;

pub use edit::*;
pub use parser::*;
pub use types::*;
