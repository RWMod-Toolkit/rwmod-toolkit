use crate::error::CoreError;
use crate::paths::resolve_writable_inside_root;
use chrono::Utc;
use serde_json::json;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub(crate) struct ProjectWriteLock(PathBuf);

impl ProjectWriteLock {
    pub(crate) fn acquire(root: &Path, operation: &str) -> Result<Self, CoreError> {
        // 与 TypeScript 写入器共用锁文件和元数据。
        let path = resolve_writable_inside_root(root, ".rwmod/locks/write.lock")?;
        fs::create_dir_all(path.parent().expect("锁文件父目录"))?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    CoreError::Message(format!(
                        "项目写事务锁已被占用：{operation}；{}",
                        path.display()
                    ))
                } else {
                    error.into()
                }
            })?;
        let lock = Self(path);
        let metadata = writeln!(
            file,
            "{}",
            json!({ "pid": std::process::id(), "operation": operation, "createdAt": Utc::now().to_rfc3339() })
        );
        drop(file);
        metadata?;
        Ok(lock)
    }
}

impl Drop for ProjectWriteLock {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_file(&self.0) {
            eprintln!("释放项目写事务锁失败：{}：{error}", self.0.display());
        }
    }
}

pub(crate) fn atomic_write(target: &Path, content: &[u8]) -> Result<(), CoreError> {
    let tmp = target.with_file_name(format!(".rwmod-tmp-{}", Uuid::new_v4()));
    atomic_write_with_temp(target, &tmp, content)
}

pub(crate) fn atomic_write_with_temp(
    target: &Path,
    tmp: &Path,
    content: &[u8],
) -> Result<(), CoreError> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = File::create_new(tmp)?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    Ok(result?)
}
