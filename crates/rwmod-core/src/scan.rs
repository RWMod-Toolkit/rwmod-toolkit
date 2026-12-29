//! 多线程并行项目扫描器：目录发现、并行文件读取/SHA-256/解析/图片头检测、
//! 静态分析、空节检查与逐字节兼容 TS 的 `projectHash` 计算。

use crate::analysis::analyze_project;
use crate::asset_visual::{parse_asset_visual_metadata, AssetVisualMetadata};
use crate::config::{load_project_config, LoadProjectConfigOptions};
use crate::diagnostics::{create_diagnostic, DiagnosticInput};
use crate::effective::{resolve_effective, EffectiveIndex, EffectiveLookups};
use crate::error::CoreError;
use crate::pack::PathRules;
use crate::paths::{canonicalize_clean, is_inside, path_key, relative_posix};
use crate::types::{IndexedAsset, IndexedConfigFile, ProjectIndex, ScanOptions};
use rwmod_parser::{parse_rwmod, CstNode, RwmodDocument};
use rwmod_schema::{
    canonical_json, cmp_en, sha256_bytes, sha256_str, Diagnostic, DiagnosticCategory,
    DiagnosticSeverity,
};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

const EXCLUDED_DIRECTORIES: &[&str] = &[".git", ".hg", ".svn", ".rwmod", ".codegraph", ".codegraph-rwmod", ".codegraph-rwmod-wsl", "node_modules"];

fn is_excluded_directory(name: &str) -> bool {
    EXCLUDED_DIRECTORIES
        .iter()
        .any(|excluded| name.eq_ignore_ascii_case(excluded))
}
pub(crate) fn has_excluded_parent(path: &str) -> bool {
    path.rsplit_once('/')
        .is_some_and(|(parent, _)| parent.split('/').any(is_excluded_directory))
}
const NAMED_SECTION_PREFIXES: &[&str] = &[
    "action_",
    "hiddenaction_",
    "turret_",
    "projectile_",
    "effect_",
    "animation_",
    "attachment_",
    "decal_",
    "resource_",
    "global_resource_",
    "leg_",
    "arm_",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileKind {
    Config,
    Asset,
}

#[derive(Debug, Clone)]
struct DiscoveredFile {
    absolute_path: PathBuf,
    path: String,
    size: usize,
    kind: FileKind,
}

fn discover_files(
    root: &Path,
    config_exts: &HashSet<String>,
    asset_exts: &HashSet<String>,
    rules: &PathRules,
    project_id: &str,
) -> Result<(Vec<DiscoveredFile>, Vec<Diagnostic>), CoreError> {
    let root_real = canonicalize_clean(root)?;
    let mut files = Vec::new();
    let mut diagnostics = Vec::new();

    fn walk(
        dir: &Path,
        root_real: &Path,
        config_exts: &HashSet<String>,
        asset_exts: &HashSet<String>,
        rules: &PathRules,
        project_id: &str,
        files: &mut Vec<DiscoveredFile>,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> Result<(), CoreError> {
        let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by(|a, b| {
            cmp_en(
                &a.file_name().to_string_lossy(),
                &b.file_name().to_string_lossy(),
            )
        });

        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let abs = entry.path();
            let Some(rel) = relative_posix(root_real, &abs) else {
                continue;
            };
            let ft = entry.file_type()?;
            if ft.is_symlink() {
                match canonicalize_clean(&abs) {
                    Err(_) => {
                        let mut inp = DiagnosticInput::new(
                            project_id,
                            "RWMOD_SYMLINK_BROKEN",
                            DiagnosticCategory::Security,
                            DiagnosticSeverity::Error,
                            format!("符号链接目标不存在：{rel}"),
                        );
                        inp.path = Some(rel);
                        diagnostics.push(create_diagnostic(inp));
                    }
                    Ok(target) => {
                        let inside_root = is_inside(root_real, &target);
                        let mut inp = DiagnosticInput::new(
                            project_id,
                            if inside_root {
                                "RWMOD_SYMLINK_IGNORED"
                            } else {
                                "RWMOD_SYMLINK_ESCAPE"
                            },
                            DiagnosticCategory::Security,
                            if inside_root {
                                DiagnosticSeverity::Warning
                            } else {
                                DiagnosticSeverity::Error
                            },
                            if inside_root {
                                format!("为防止循环与别名，扫描忽略符号链接：{rel}")
                            } else {
                                format!("符号链接越过模组根目录：{rel}")
                            },
                        );
                        inp.path = Some(rel);
                        diagnostics.push(create_diagnostic(inp));
                    }
                }
                continue;
            }
            if ft.is_dir() {
                if !is_excluded_directory(&name) {
                    walk(
                        &abs,
                        root_real,
                        config_exts,
                        asset_exts,
                        rules,
                        project_id,
                        files,
                        diagnostics,
                    )?;
                }
                continue;
            }
            if !ft.is_file() || name.to_ascii_lowercase().ends_with(".bak") {
                continue;
            }
            if !rules.is_included(&rel) {
                continue;
            }
            let ext = Path::new(&name)
                .extension()
                .map(|s| format!(".{}", s.to_string_lossy().to_ascii_lowercase()))
                .unwrap_or_default();
            let kind = if config_exts.contains(&ext) {
                FileKind::Config
            } else if asset_exts.contains(&ext) {
                FileKind::Asset
            } else {
                continue;
            };
            let size = entry.metadata()?.len() as usize;
            files.push(DiscoveredFile {
                absolute_path: abs,
                path: rel,
                size,
                kind,
            });
        }
        Ok(())
    }

    walk(
        &root_real,
        &root_real,
        config_exts,
        asset_exts,
        rules,
        project_id,
        &mut files,
        &mut diagnostics,
    )?;
    files.sort_by(|a, b| cmp_en(&a.path, &b.path));
    Ok((files, diagnostics))
}

struct LoadedItem {
    file: DiscoveredFile,
    content_hash: String,
    document: Option<RwmodDocument>,
    visual: Option<AssetVisualMetadata>,
}

/// 使用标准库 `std::thread::scope` 并发读取、哈希并解析所有文件（零外部线程池依赖）。
fn load_and_parse_parallel(
    files: &[DiscoveredFile],
    overlay: Option<&HashMap<String, Option<Vec<u8>>>>,
    mode: ScanMode,
    baseline: Option<&ProjectIndex>,
) -> Result<Vec<LoadedItem>, CoreError> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(files.len())
        .min(16);

    let configs: HashMap<_,_> = baseline.into_iter().flat_map(|b|b.config_files.iter().map(|f|(&f.path,f))).collect();
    let assets: HashMap<_,_> = baseline.into_iter().flat_map(|b|b.assets.iter().map(|f|(&f.path,f))).collect();
    let next_idx = AtomicUsize::new(0);
    let results: Vec<std::sync::Mutex<Option<Result<LoadedItem, CoreError>>>> = (0..files.len())
        .map(|_| std::sync::Mutex::new(None))
        .collect();

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                if idx >= files.len() {
                    break;
                }
                let f = &files[idx];
                let res = (|| -> Result<LoadedItem, CoreError> {
                    let bytes = if let Some(Some(buf)) = overlay.and_then(|o| o.get(&f.path)) {
                        buf.clone()
                    } else {
                        std::fs::read(&f.absolute_path)?
                    };
                    let content_hash = sha256_bytes(&bytes);
                    if mode==ScanMode::Hash {
                        return Ok(LoadedItem{file:f.clone(),content_hash,document:None,visual:None});
                    }
                    match f.kind {
                        FileKind::Config => {
                            let document = configs.get(&f.path).filter(|p|p.content_hash==content_hash)
                                .map_or_else(||parse_rwmod(&bytes),|p|p.document.clone());
                            Ok(LoadedItem {
                                file: f.clone(),
                                content_hash,
                                document: Some(document),
                                visual: None,
                            })
                        }
                        FileKind::Asset => {
                            let visual = if mode==ScanMode::Full {
                                assets.get(&f.path).filter(|p|p.content_hash==content_hash)
                                    .map_or_else(||parse_asset_visual_metadata(&bytes),|p|p.visual.clone())
                            } else {None};
                            Ok(LoadedItem {
                                file: f.clone(),
                                content_hash,
                                document: None,
                                visual,
                            })
                        }
                    }
                })();
                *results[idx].lock().unwrap() = Some(res);
            });
        }
    });

    let mut out = Vec::with_capacity(files.len());
    for slot in results {
        let item = slot.into_inner().unwrap().unwrap()?;
        out.push(item);
    }
    Ok(out)
}

pub fn scan_project(
    path_or_dir: &Path,
    options: ScanOptions,
) -> Result<ProjectIndex, CoreError> {
    scan_project_with_overlay(path_or_dir, options, None)
}

pub fn scan_project_with_overlay(
    path_or_dir: &Path,
    options: ScanOptions,
    overlay: Option<&HashMap<String, Option<Vec<u8>>>>,
) -> Result<ProjectIndex, CoreError> {
    let mut loaded = load_project_config(
        path_or_dir,
        LoadProjectConfigOptions {
            allow_missing: true,
            search_parents: true,
        },
    )?;
    if let Some(Some(cfg_bytes)) = overlay.and_then(|o| o.get("rwmod.config.json")) {
        let text = std::str::from_utf8(cfg_bytes)
            .map_err(|_| CoreError::Message("rwmod.config.json 不是有效 UTF-8".to_string()))?;
        loaded.config = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text))?;
        loaded.config.validate()?;
    }

    scan_loaded(loaded,options,overlay,ScanMode::Full,None).map(|(index,_)|index)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ScanMode { Full, Hash, Inheritance, Config }

pub fn scan_loaded(loaded:crate::config::LoadedProjectConfig, options:ScanOptions,
    overlay:Option<&HashMap<String,Option<Vec<u8>>>>,mode:ScanMode,baseline:Option<&ProjectIndex>) -> Result<(ProjectIndex,usize),CoreError>{
    let root = canonicalize_clean(&loaded.root)?;
    let config_exts: HashSet<String> = loaded
        .config
        .config_extensions
        .iter()
        .chain(loaded.config.custom_extensions.iter())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let asset_exts: HashSet<String> = loaded
        .config
        .asset_extensions
        .iter().filter(|_|mode!=ScanMode::Config)
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let rules = PathRules::compile(&loaded.config.packing.include, &loaded.config.packing.exclude)?;

    let (discovered_files, mut diagnostics) = discover_files(
        &root,
        &config_exts,
        &asset_exts,
        &rules,
        &loaded.config.project_id,
    )?;

    // 应用 overlay（新建/覆盖/删除虚拟文件）
    let mut file_map: HashMap<String, DiscoveredFile> = discovered_files
        .into_iter()
        .map(|f| (f.path.clone(), f))
        .collect();
    if let Some(ov) = overlay {
        for (p, content_opt) in ov {
            match content_opt {
                None => {
                    file_map.remove(p);
                }
                Some(bytes) => {
                    if !rules.is_included(p) || has_excluded_parent(p) {
                        continue;
                    }
                    let ext = Path::new(p)
                        .extension()
                        .map(|s| format!(".{}", s.to_string_lossy().to_ascii_lowercase()))
                        .unwrap_or_default();
                    let kind = if config_exts.contains(&ext) {
                        FileKind::Config
                    } else if asset_exts.contains(&ext) {
                        FileKind::Asset
                    } else {
                        continue;
                    };
                    file_map.insert(
                        p.clone(),
                        DiscoveredFile {
                            absolute_path: root.join(p),
                            path: p.clone(),
                            size: bytes.len(),
                            kind,
                        },
                    );
                }
            }
        }
    }

    let mut all_files: Vec<DiscoveredFile> = file_map.into_values().collect();
    all_files.sort_by(|a, b| cmp_en(&a.path, &b.path));

    let loaded_items = load_and_parse_parallel(&all_files, overlay, mode,baseline)?;
    let bytes_read=loaded_items.iter().filter(|item| !overlay.is_some_and(|o|o.contains_key(&item.file.path))).map(|item|item.file.size).sum();
    let hash_entries:Vec<_>=loaded_items.iter().map(|item|json!({"path":item.file.path,"hash":item.content_hash})).collect();
    let project_hash=sha256_str(&canonical_json(&json!({"config":loaded.config,"files":hash_entries})));
    if mode!=ScanMode::Full {
        let config_files:Vec<_>=loaded_items.into_iter().filter_map(|item|item.document.map(|document|IndexedConfigFile{
            path:item.file.path, absolute_path:item.file.absolute_path,content_hash:item.content_hash,size:document.source.len(),document
        })).collect();
        let references=if mode==ScanMode::Hash {vec![]} else {crate::file_inheritance(&loaded.config,&config_files)};
        return Ok((ProjectIndex {config:loaded.config,config_path:loaded.config_path,root,project_hash,config_files,
            assets:vec![],symbols:vec![],references,diagnostics:vec![]},bytes_read));
    }

    let mut config_files: Vec<IndexedConfigFile> = Vec::new();
    let mut assets: Vec<IndexedAsset> = Vec::new();
    let mut case_paths: HashMap<String, String> = HashMap::with_capacity(loaded_items.len());
    let mut empty_sections: Vec<(String, String, rwmod_parser::ByteSpan, usize, bool)> = Vec::new();


    for item in loaded_items {
        let pkey = path_key(&item.file.path);
        if let Some(prior) = case_paths.get(&pkey) {
            if prior != &item.file.path {
                let mut inp = DiagnosticInput::new(
                    &loaded.config.project_id,
                    "RWMOD_PATH_CASE_COLLISION",
                    DiagnosticCategory::Compatibility,
                    DiagnosticSeverity::Error,
                    format!("路径仅大小写不同，在部分平台会冲突：{prior} 与 {}", item.file.path),
                );
                inp.path = Some(item.file.path.clone());
                diagnostics.push(create_diagnostic(inp));
            }
        } else {
            case_paths.insert(pkey, item.file.path.clone());
        }

        if item.file.kind == FileKind::Asset {
            assets.push(IndexedAsset {
                path: item.file.path,
                absolute_path: item.file.absolute_path.to_string_lossy().into_owned(),
                content_hash: item.content_hash,
                size: item.file.size,
                visual: item.visual,
            });
            continue;
        }

        let doc = item.document.unwrap();
        for issue in &doc.issues {
            let mut inp = DiagnosticInput::new(
                &loaded.config.project_id,
                issue.code,
                DiagnosticCategory::Syntax,
                DiagnosticSeverity::Error,
                issue.message.clone(),
            );
            inp.path = Some(item.file.path.clone());
            inp.range = Some(issue.range);
            inp.details.insert("line".to_string(), json!(issue.line));
            diagnostics.push(create_diagnostic(inp));
        }

        // 单遍空节检查（O(N)）
        let mut seen_sections: HashSet<String> = HashSet::new();
        let mut props_by_sec: HashMap<String, HashSet<String>> = HashMap::new();
        let mut sec_node_by_lower: HashMap<String, (String, rwmod_parser::ByteSpan)> = HashMap::new();

        for (idx, node) in doc.nodes.iter().enumerate() {
            match node {
                CstNode::Section { base, name, .. } => {
                    let lower = name.to_ascii_lowercase();
                    let duplicate = !seen_sections.insert(lower.clone());
                    sec_node_by_lower
                        .entry(lower.clone())
                        .or_insert_with(|| (name.clone(), base.range));
                    if NAMED_SECTION_PREFIXES.iter().any(|p| lower.starts_with(p)) {
                        let mut non_blank = false;
                        for cand in &doc.nodes[idx + 1..] {
                            if matches!(cand, CstNode::Section { .. }) {
                                break;
                            }
                            if !matches!(cand, CstNode::Blank { .. }) {
                                non_blank = true;
                                break;
                            }
                        }
                        if !non_blank {
                            empty_sections.push((
                                item.file.path.clone(),
                                name.clone(),
                                base.range,
                                base.line,
                                duplicate,
                            ));
                        }
                    }
                }
                CstNode::Property {
                    section: Some(sec),
                    key,
                    ..
                } => {
                    props_by_sec
                        .entry(sec.to_ascii_lowercase())
                        .or_default()
                        .insert(key.to_ascii_lowercase());
                }
                _ => {}
            }
        }

        for (sec_lower, keys) in &props_by_sec {
            if !sec_lower.starts_with("hiddenaction_")
                || !keys.contains("addactioncooldowntime")
                || keys.contains("addactioncooldownapplytoactions")
                || (!keys.contains("autotrigger") && !keys.contains("autotriggeronevent"))
            {
                continue;
            }
            let (display_sec, range) = sec_node_by_lower
                .get(sec_lower)
                .map(|(n, r)| (n.as_str(), Some(*r)))
                .unwrap_or((sec_lower.as_str(), None));
            let mut inp = DiagnosticInput::new(
                &loaded.config.project_id,
                "RWMOD_AUTOTRIGGER_ACTION_COOLDOWN",
                DiagnosticCategory::Type,
                DiagnosticSeverity::Error,
                format!("[{display_sec}] 的自动触发不能用 addActionCooldownTime 节流；请检查 [core] autoTriggerCooldownTime"),
            );
            inp.path = Some(item.file.path.clone());
            inp.range = range;
            inp.engine_fatal = false;
            inp.details
                .insert("section".to_string(), json!(display_sec));
            diagnostics.push(create_diagnostic(inp));
        }

        config_files.push(IndexedConfigFile {
            path: item.file.path,
            absolute_path: item.file.absolute_path,
            content_hash: item.content_hash,
            size: item.file.size,
            document: doc,
        });
    }

    config_files.sort_by(|a, b| cmp_en(&a.path, &b.path));
    assets.sort_by(|a, b| cmp_en(&a.path, &b.path));

    let analysis = analyze_project(
        &loaded.config,
        &config_files,
        &assets,
        options.include_orphan_asset_diagnostics,
    );
    diagnostics.extend(analysis.diagnostics);

    // 结合有效继承过滤空节诊断（复用 analysis 已算好的 effective_by_entry，避免重复展开）
    if !empty_sections.is_empty() {
        let fallback_idx = EffectiveIndex {
            config: &loaded.config,
            config_files: &config_files,
            references: &analysis.references,
        };
        let mut fallback_lookups: Option<EffectiveLookups<'_>> = None;
        for (path, name, range, line, duplicate) in empty_sections {
            if !duplicate {
                let pkey = path_key(&path);
                let has_props = if let Some(eff) = analysis.effective_by_entry.get(&pkey) {
                    let target = name.to_lowercase();
                    eff.properties
                        .iter()
                        .any(|p| p.section.to_lowercase() == target)
                } else {
                    let lookups = fallback_lookups
                        .get_or_insert_with(|| EffectiveLookups::build(&fallback_idx));
                    resolve_effective(&fallback_idx, lookups, &path, Some(&name))
                        .map(|eff| !eff.properties.is_empty())
                        .unwrap_or(false)
                };
                if has_props {
                    continue;
                }
            }
            let mut inp = DiagnosticInput::new(
                &loaded.config.project_id,
                "RWMOD_EMPTY_SECTION",
                DiagnosticCategory::Syntax,
                if duplicate {
                    DiagnosticSeverity::Info
                } else {
                    DiagnosticSeverity::Warning
                },
                if duplicate {
                    format!("命名节 [{name}] 是无效但无害的重复空节")
                } else {
                    format!("命名节 [{name}] 为空，原版引擎可加载但该占位当前无实现")
                },
            );
            inp.path = Some(path);
            inp.range = Some(range);
            inp.engine_fatal = false;
            inp.details.insert("line".to_string(), json!(line));
            inp.details.insert("section".to_string(), json!(name));
            inp.details
                .insert("suggestedOperation".to_string(), json!("removeEmptySection"));
            inp.details.insert("engineFatal".to_string(), json!(false));
            diagnostics.push(create_diagnostic(inp));
        }
    }

    diagnostics.sort_by(|a, b| cmp_en(&a.diagnostic_id, &b.diagnostic_id));

    Ok((ProjectIndex {
        config: loaded.config,
        config_path: loaded.config_path,
        root,
        project_hash,
        config_files,
        assets,
        symbols: analysis.symbols,
        references: analysis.references,
        diagnostics,
    },bytes_read))
}
