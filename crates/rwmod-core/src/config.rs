//! 项目配置加载、默认配置生成与初始化。

use crate::error::CoreError;
use crate::paths::canonicalize_clean;
use rwmod_schema::{
    is_valid_project_id, sha256_str, GameChannel, GameVersion, ProjectConfig, ProjectPacking,
    ProjectPermissions, ProjectTarget, ProjectType, SimulatorConfig, SCHEMA_VERSION,
};
use std::path::{Path, PathBuf};

pub const PROJECT_CONFIG_FILENAME: &str = "rwmod.config.json";

#[derive(Debug, Clone)]
pub struct LoadedProjectConfig {
    pub config: ProjectConfig,
    pub config_path: PathBuf,
    pub project_root: PathBuf,
    pub root: PathBuf,
    pub configured: bool,
    pub initialized: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
pub struct LoadProjectConfigOptions {
    pub allow_missing: bool,
    pub search_parents: bool,
}

impl Default for LoadProjectConfigOptions {
    fn default() -> Self {
        Self {
            allow_missing: false,
            search_parents: true,
        }
    }
}

pub fn create_default_project_config(project_id: &str) -> ProjectConfig {
    ProjectConfig {
        schema_version: SCHEMA_VERSION.to_string(),
        project_id: project_id.to_string(),
        project_type: ProjectType::Mod,
        target: ProjectTarget {
            primary: GameVersion {
                version: "1.15".to_string(),
                channel: GameChannel::Stable,
            },
            compatibility: Vec::new(),
        },
        mod_root: ".".to_string(),
        config_extensions: vec![".ini".to_string(), ".template".to_string()],
        custom_extensions: Vec::new(),
        asset_extensions: vec![
            ".png".to_string(),
            ".jpg".to_string(),
            ".jpeg".to_string(),
            ".webp".to_string(),
            ".ogg".to_string(),
            ".wav".to_string(),
            ".mp3".to_string(),
        ],
        permissions: ProjectPermissions { write: false },
        simulator: SimulatorConfig::default(),
        packing: ProjectPacking {
            include: vec!["**/*".to_string()],
            exclude: vec![
                ".rwmod/**".to_string(),
                ".release/**".to_string(),
                ".codegraph/**".to_string(),
                ".git/**".to_string(),
                "**/*.bak".to_string(),
            ],
            fixed_timestamp: "1980-01-01T00:00:00.000Z".to_string(),
            output_name: format!("{project_id}.zip"),
        },
        probe: None,
    }
}

pub fn default_project_id(root: &Path) -> String {
    let name = root
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "mod".to_string());
    if is_valid_project_id(&name) {
        name
    } else {
        format!("mod-{}", &sha256_str(&name)[..16])
    }
}

pub fn load_project_config(
    path_or_dir: &Path,
    options: LoadProjectConfigOptions,
) -> Result<LoadedProjectConfig, CoreError> {
    let requested = if path_or_dir.is_absolute() {
        path_or_dir.to_path_buf()
    } else {
        std::env::current_dir()?.join(path_or_dir)
    };
    let explicit = requested
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(".json");

    let project_directory = if explicit {
        let parent = requested
            .parent()
            .ok_or_else(|| CoreError::Message(format!("无效配置路径：{}", requested.display())))?;
        canonicalize_clean(parent).unwrap_or_else(|_| parent.to_path_buf())
    } else {
        let real = canonicalize_clean(&requested)?;
        if !real.is_dir() {
            return Err(CoreError::Message(format!(
                "项目位置不是目录：{}",
                requested.display()
            )));
        }
        real
    };

    let mut directory = project_directory.clone();
    loop {
        let config_path = if explicit {
            requested.clone()
        } else {
            directory.join(PROJECT_CONFIG_FILENAME)
        };
        match std::fs::read_to_string(&config_path) {
            Ok(raw) => {
                let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
                let config: ProjectConfig = serde_json::from_str(text).map_err(|e| {
                    CoreError::Message(format!(
                        "项目配置不是有效 JSON：{}（{e}）",
                        config_path.display()
                    ))
                })?;
                config.validate()?;
                let root = if config.mod_root == "." {
                    directory.clone()
                } else {
                    directory.join(&config.mod_root)
                };
                return Ok(LoadedProjectConfig {
                    config,
                    config_path,
                    project_root: directory,
                    root,
                    configured: true,
                    initialized: None,
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if explicit || !options.search_parents {
                    break;
                }
                match directory.parent() {
                    Some(parent) if parent != directory => directory = parent.to_path_buf(),
                    _ => break,
                }
            }
            Err(e) => return Err(CoreError::Io(e)),
        }
    }

    let config_path = if explicit {
        requested
    } else {
        project_directory.join(PROJECT_CONFIG_FILENAME)
    };
    if !options.allow_missing {
        return Err(CoreError::NotFound(format!(
            "项目配置不存在：{}；请先运行 project init",
            config_path.display()
        )));
    }
    let config = create_default_project_config(&default_project_id(&project_directory));
    Ok(LoadedProjectConfig {
        config,
        config_path,
        project_root: project_directory.clone(),
        root: project_directory,
        configured: false,
        initialized: None,
    })
}

pub fn initialize_project_config(
    path_or_dir: &Path,
    project_id: Option<&str>,
) -> Result<LoadedProjectConfig, CoreError> {
    let requested = if path_or_dir.is_absolute() {
        path_or_dir.to_path_buf()
    } else {
        std::env::current_dir()?.join(path_or_dir)
    };
    let explicit = requested
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(".json");
    let target_dir = if explicit {
        requested
            .parent()
            .ok_or_else(|| CoreError::Message("无效配置路径".to_string()))?
            .to_path_buf()
    } else {
        requested.clone()
    };
    std::fs::create_dir_all(&target_dir)?;

    let loaded = load_project_config(
        &requested,
        LoadProjectConfigOptions {
            allow_missing: true,
            search_parents: false,
        },
    )?;
    if loaded.configured {
        if let Some(pid) = project_id {
            if pid != loaded.config.project_id {
                return Err(CoreError::Message(format!(
                    "当前项目 ID 为 {}，与请求的 {pid} 不一致",
                    loaded.config.project_id
                )));
            }
        }
        return Ok(LoadedProjectConfig {
            initialized: Some(false),
            ..loaded
        });
    }

    let pid = project_id.unwrap_or(&loaded.config.project_id);
    let config = create_default_project_config(pid);
    config.validate()?;
    let json = format!("{}\n", serde_json::to_string_pretty(&config)?);
    std::fs::write(&loaded.config_path, json)?;
    Ok(LoadedProjectConfig {
        config,
        configured: true,
        initialized: Some(true),
        ..loaded
    })
}
