//! 相对路径规范化、大小写无关键、受保护路径检查与符号链接越界防御。

use crate::error::CoreError;
use std::path::{Component, Path, PathBuf};

const PROTECTED_PATH_PREFIXES: [&str; 4] = [".rwmod/", ".git/", ".hg/", ".svn/"];

pub fn normalize_relative_path(input: &str) -> Result<String, CoreError> {
    if input.contains('\0') {
        return Err(CoreError::Message("路径不能包含空字符".to_string()));
    }
    let bytes = input.as_bytes();
    let is_abs = bytes.first().is_some_and(|&b| b == b'/' || b == b'\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':');
    if is_abs {
        return Err(CoreError::Message(format!(
            "路径必须相对于模组根目录：{input}"
        )));
    }
    let mut normalized: Vec<&str> = Vec::new();
    for part in input.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            if normalized.pop().is_none() {
                return Err(CoreError::Message(format!(
                    "路径越过模组根目录：{input}"
                )));
            }
            continue;
        }
        normalized.push(part);
    }
    if normalized.is_empty() {
        Ok(".".to_string())
    } else {
        Ok(normalized.join("/"))
    }
}

/// 路径规范化小写键（用于跨平台大小写冲突与查找）。
pub fn path_key(path: &str) -> String {
    let relative = normalize_relative_path(path).unwrap_or_else(|_| path.replace('\\', "/"));
    icu_normalizer::ComposingNormalizer::new_nfc().normalize(&relative).to_lowercase()
}

pub fn normalize_mutable_project_path(
    input: &str,
    allow_project_config: bool,
) -> Result<String, CoreError> {
    let path = normalize_relative_path(input)?;
    let lower = path.to_lowercase();
    if path == "."
        || lower.split('/').any(|part| matches!(part, ".codegraph" | ".codegraph-rwmod" | ".codegraph-rwmod-wsl"))
        || (lower == "rwmod.config.json" && !allow_project_config)
        || PROTECTED_PATH_PREFIXES
            .iter()
            .any(|p| format!("{lower}/").starts_with(p))
        || lower.ends_with(".bak")
    {
        return Err(CoreError::Message(format!("不能写入受保护路径：{input}")));
    }
    Ok(path)
}

pub fn relative_posix(root: &Path, target: &Path) -> Option<String> {
    let rel = target.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

/// 剥离 Windows `\\?\` 扩展前缀，便于对外输出和比较。
pub fn clean_windows_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

pub fn canonicalize_clean(path: &Path) -> Result<PathBuf, CoreError> {
    Ok(clean_windows_prefix(std::fs::canonicalize(path)?))
}

pub fn is_inside(root: &Path, candidate: &Path) -> bool {
    let r = clean_windows_prefix(root.to_path_buf());
    let c = clean_windows_prefix(candidate.to_path_buf());
    #[cfg(windows)]
    {
        let rs = r.to_string_lossy().to_lowercase();
        let cs = c.to_string_lossy().to_lowercase();
        if cs == rs {
            return true;
        }
        let prefix = if rs.ends_with('\\') {
            rs
        } else {
            format!("{rs}\\")
        };
        cs.starts_with(&prefix)
    }
    #[cfg(not(windows))]
    {
        c.starts_with(&r)
    }
}

pub fn resolve_writable_inside_root(
    root: &Path,
    relative_path: &str,
) -> Result<PathBuf, CoreError> {
    let normalized = normalize_relative_path(relative_path)?;
    let root_real = canonicalize_clean(root)?;
    let mut current = root_real.clone();
    if normalized != "." {
        for part in normalized.split('/') {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(CoreError::Message(format!(
                            "可写路径不能经过符号链接：{relative_path}"
                        )));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(e) => return Err(CoreError::Io(e)),
            }
        }
    }
    let final_path = if normalized == "." {
        root_real.clone()
    } else {
        let mut p = root_real.clone();
        for part in normalized.split('/') {
            p.push(part);
        }
        p
    };
    if !is_inside(&root_real, &final_path) {
        return Err(CoreError::Message(format!(
            "路径越过模组根目录：{relative_path}"
        )));
    }
    Ok(final_path)
}
