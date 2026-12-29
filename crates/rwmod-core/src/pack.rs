//! Glob 包含/排除规则与确定性 ZIP/RWMOD 打包实现（固定 DOS 时间戳，零外部 ZIP crate）。

use crate::config::{load_project_config, LoadProjectConfigOptions};
use crate::error::CoreError;
use crate::paths::{canonicalize_clean, normalize_relative_path, relative_posix, resolve_writable_inside_root};
use crate::project_write::{atomic_write, ProjectWriteLock};
use chrono::{DateTime, Datelike, Timelike};
use flate2::write::DeflateEncoder;
use flate2::Compression;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use rwmod_parser::{parse_rwmod, CstNode};
use rwmod_schema::{cmp_en, sha256_bytes};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackResult {
    pub output_path: String,
    pub zip_output_path: String,
    pub rwmod_output_path: String,
    pub file_count: usize,
    pub size: usize,
    pub content_hash: String,
    pub entries: Vec<String>,
}

pub struct PathRules {
    include: GlobSet,
    exclude: GlobSet,
}

impl PathRules {
    pub fn compile(include: &[String], exclude: &[String]) -> Result<Self, CoreError> {
        let mut inc = GlobSetBuilder::new();
        for pat in include {
            let g = GlobBuilder::new(pat)
                .literal_separator(true)
                .build()
                .map_err(|e| CoreError::Message(format!("无效 include glob `{pat}`：{e}")))?;
            inc.add(g);
        }
        let mut exc = GlobSetBuilder::new();
        for pat in exclude {
            let g = GlobBuilder::new(pat)
                .literal_separator(true)
                .build()
                .map_err(|e| CoreError::Message(format!("无效 exclude glob `{pat}`：{e}")))?;
            exc.add(g);
        }
        Ok(Self {
            include: inc
                .build()
                .map_err(|e| CoreError::Message(format!("include glob 编译失败：{e}")))?,
            exclude: exc
                .build()
                .map_err(|e| CoreError::Message(format!("exclude glob 编译失败：{e}")))?,
        })
    }

    pub fn is_included(&self, path: &str) -> bool {
        self.include.is_match(path) && !self.exclude.is_match(path)
    }
}

pub fn included_by_rules(path: &str, include: &[String], exclude: &[String]) -> bool {
    PathRules::compile(include, exclude)
        .map(|r| r.is_included(path))
        .unwrap_or(false)
}

pub fn is_simulator_runtime_input(path: &str, is_dir: bool) -> bool {
    let lower = path.to_ascii_lowercase();
    let filename = lower.rsplit('/').next().unwrap_or(&lower);
    if filename.ends_with(".rwmod") {return false;}
    if lower == "knowledge/local" || lower.starts_with("knowledge/local/") {
        return false;
    }
    if is_dir {
        return !filename.starts_with('.') && filename != "node_modules";
    }
    let ext = Path::new(filename)
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    !lower.ends_with(".bak")
        && !lower.ends_with(".rwsim.json")
        && !matches!(ext.as_str(), ".xls" | ".xlsx" | ".xlsm" | ".xlsb" | ".md" | ".markdown")
        && !matches!(filename, "rwmod.config.json" | "codegraph.json" | "build.json")
}

fn fixed_dos_datetime(iso: &str) -> Result<(u16, u16), CoreError> {
    let dt = DateTime::parse_from_rfc3339(iso)
        .map_err(|_| CoreError::Message(format!("固定 ZIP 时间戳无效：{iso}")))?
        .to_utc();
    let year = dt.year();
    if !(1980..=2107).contains(&year) {
        return Err(CoreError::Message(
            "ZIP 固定时间戳年份必须位于 1980 到 2107".to_string(),
        ));
    }
    let dos_date = (((year - 1980) as u16) << 9) | ((dt.month() as u16) << 5) | (dt.day() as u16);
    let dos_time =
        ((dt.hour() as u16) << 11) | ((dt.minute() as u16) << 5) | ((dt.second() / 2) as u16);
    Ok((dos_time, dos_date))
}

/// 生成确定性标准 ZIP 字节流（DEFLATE level 9 + 固定 DOS 时间戳）。
pub fn build_deterministic_zip(entries: &[(String, Vec<u8>)], iso_timestamp: &str) -> Result<Vec<u8>, CoreError> {
    let (dos_time, dos_date) = fixed_dos_datetime(iso_timestamp)?;
    let mut out = Vec::new();
    let mut central = Vec::new();

    for (name, data) in entries {
        let name_bytes = name.as_bytes();
        let crc = crc32fast::hash(data);
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        enc.write_all(data)?;
        let compressed = enc.finish()?;
        let (method, payload): (u16, &[u8]) = if compressed.len() < data.len() {
            (8, &compressed)
        } else {
            (0, data)
        };

        let local_offset = out.len() as u32;
        // Local File Header
        out.extend_from_slice(&0x04034b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&dos_time.to_le_bytes());
        out.extend_from_slice(&dos_date.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(payload);

        // Central Directory Entry
        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&dos_time.to_le_bytes());
        central.extend_from_slice(&dos_date.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra
        central.extend_from_slice(&0u16.to_le_bytes()); // comment
        central.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central.extend_from_slice(&local_offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }

    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);

    // End of Central Directory
    let count = entries.len() as u16;
    out.extend_from_slice(&0x06054b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

fn read_mod_title(root: &Path) -> Result<String, CoreError> {
    let path = root.join("mod-info.txt");
    let bytes = std::fs::read(&path)?;
    let doc = parse_rwmod(&bytes);
    if !doc.issues.is_empty() {
        return Err(CoreError::Message(format!(
            "mod-info.txt 不是有效的 RWMod 配置：{}",
            path.display()
        )));
    }
    let mut titles = Vec::new();
    for node in &doc.nodes {
        if let CstNode::Property {
            section: Some(sec),
            key,
            value,
            ..
        } = node
        {
            if sec.eq_ignore_ascii_case("mod") && key.eq_ignore_ascii_case("title") {
                titles.push(value.clone());
            }
        }
    }
    if titles.len() != 1 {
        return Err(CoreError::Message(
            "mod-info.txt 的 [mod] 必须且只能包含一个 title 键".to_string(),
        ));
    }
    let title = titles.remove(0);
    let lower = title.to_ascii_lowercase();
    let bad = title.is_empty()
        || title.encode_utf16().count() > 249
        || matches!(title.to_ascii_lowercase().as_str(),"con"|"prn"|"aux"|"nul")
        || lower.strip_prefix("com").or_else(|| lower.strip_prefix("lpt")).is_some_and(|n| matches!(n.as_bytes(), [b'1'..=b'9']))
        || title == "."
        || title == ".."
        || title.chars().any(|c| {
            matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 0x20
        })
        || title.ends_with([' ', '.']);
    if bad {
        return Err(CoreError::Message(format!(
            "mod-info.txt 的 title 不能用作发布文件名：{title:?}"
        )));
    }
    Ok(title)
}

pub fn pack_project(path_or_dir: &Path, output_path: Option<&str>) -> Result<PackResult, CoreError> {
    let lock_root = load_project_config(path_or_dir, LoadProjectConfigOptions::default())?.root;
    let _lock = ProjectWriteLock::acquire(&lock_root, "packProject")?;
    let loaded = load_project_config(path_or_dir, LoadProjectConfigOptions::default())?;
    let root_real = canonicalize_clean(&loaded.root)?;
    if canonicalize_clean(&lock_root)? != root_real {
        return Err(CoreError::Message("打包项目根目录已变更，请重试".into()));
    }
    let title = read_mod_title(&root_real)?;

    let zip_output = resolve_writable_inside_root(&root_real, &format!(".release/zip/{title}.zip"))?;
    let rwmod_output =
        resolve_writable_inside_root(&root_real, &format!(".release/rwmod/{title}.rwmod"))?;
    let test_root = resolve_writable_inside_root(&root_real, ".release/test")?;
    std::fs::create_dir_all(&test_root)?;

    let req_out = output_path.unwrap_or(&loaded.config.packing.output_name);
    let path = Path::new(req_out);
    let relative = if path.is_absolute() {
        path.strip_prefix(&test_root).map_err(|_|CoreError::Message("打包输出越过模组根目录的 .release/test".into()))?
    } else {path};
    let norm_out = normalize_relative_path(&relative.to_string_lossy())?;
    if norm_out == "." {
        return Err(CoreError::Message("打包输出不能是测试产物目录".to_string()));
    }
    let output = resolve_writable_inside_root(&test_root, &norm_out)?;
    let rules = PathRules::compile(&loaded.config.packing.include, &loaded.config.packing.exclude)?;

    let mut discovered: Vec<(String, PathBuf)> = Vec::new();
    let out_lower = output.to_string_lossy().to_lowercase();
    for entry in walkdir::WalkDir::new(&root_real)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_symlink() {
                return false;
            }
            if e.file_type().is_dir() {
                if let Some(rel) = relative_posix(&root_real, e.path()) {
                    return is_simulator_runtime_input(&rel, true);
                }
            }
            true
        })
    {
        let entry = entry.map_err(|e| CoreError::Message(format!("遍历目录失败：{e}")))?;
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.path().to_string_lossy().to_lowercase() == out_lower {
            continue;
        }
        let Some(rel) = relative_posix(&root_real, entry.path()) else {
            continue;
        };
        if !is_simulator_runtime_input(&rel, false) || !rules.is_included(&rel) {
            continue;
        }
        discovered.push((rel, entry.path().to_path_buf()));
    }
    discovered.sort_by(|a, b| cmp_en(&a.0, &b.0));

    let mut zip_entries = Vec::with_capacity(discovered.len());
    let mut entry_names = Vec::with_capacity(discovered.len());
    for (rel, abs) in &discovered {
        zip_entries.push((rel.clone(), std::fs::read(abs)?));
        entry_names.push(rel.clone());
    }
    let archive = build_deterministic_zip(&zip_entries, &loaded.config.packing.fixed_timestamp)?;

    let mut unique_outputs: BTreeMap<String, PathBuf> = BTreeMap::new();
    for p in [&zip_output, &rwmod_output, &output] {
        unique_outputs.insert(p.to_string_lossy().to_lowercase(), p.clone());
    }
    for p in unique_outputs.values() {
        atomic_write(p, &archive)?;
    }

    Ok(PackResult {
        output_path: output.to_string_lossy().into_owned(),
        zip_output_path: zip_output.to_string_lossy().into_owned(),
        rwmod_output_path: rwmod_output.to_string_lossy().into_owned(),
        file_count: entry_names.len(),
        size: archive.len(),
        content_hash: sha256_bytes(&archive),
        entries: entry_names,
    })
}
