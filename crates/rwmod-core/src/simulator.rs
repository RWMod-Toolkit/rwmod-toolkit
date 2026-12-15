//! 仿真器本机登记与回环 TCP JSONL 协议客户端（不重构原版 1.15 Java 仿真引擎）。

use crate::config::{load_project_config, LoadProjectConfigOptions};
use crate::error::CoreError;
use crate::paths::canonicalize_clean;
use rwmod_schema::{
    SimulatorLocalConfig, SimulatorSessionRegistration, SimulatorWireRequest,
    SimulatorWireResponse, SCHEMA_VERSION, SIMULATOR_MAX_FRAME_BYTES, SIMULATOR_PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

pub fn default_simulator_local_config_path() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local).join("rwmod-toolkit").join("local.json");
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("rwmod-toolkit")
        .join("local.json")
}

pub fn load_simulator_local_config(path: &Path) -> Result<SimulatorLocalConfig, CoreError> {
    match std::fs::read_to_string(path) {
        Ok(raw) => Ok(serde_json::from_str(&raw)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SimulatorLocalConfig {
            schema_version: SCHEMA_VERSION.to_string(),
            ..Default::default()
        }),
        Err(e) => Err(CoreError::Io(e)),
    }
}

pub fn save_simulator_local_config(
    config: &SimulatorLocalConfig,
    path: &Path,
) -> Result<(), CoreError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_file_name(format!("local.json.tmp-{}", Uuid::new_v4()));
    std::fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(config)?))?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub fn link_simulator_home(
    directory: &Path,
    config_path: &Path,
) -> Result<SimulatorLocalConfig, CoreError> {
    let real = canonicalize_clean(directory)?;
    if !real.is_dir() {
        return Err(CoreError::Message(format!(
            "路径不是目录：{}",
            directory.display()
        )));
    }
    let mut cfg = load_simulator_local_config(config_path)?;
    cfg.schema_version = SCHEMA_VERSION.to_string();
    cfg.simulator_home = Some(real.to_string_lossy().into_owned());
    save_simulator_local_config(&cfg, config_path)?;
    Ok(cfg)
}

pub fn link_simulator_source(
    source: &Path,
    dependency_id: Option<&str>,
    config_path: &Path,
) -> Result<Value, CoreError> {
    let real = canonicalize_clean(source)?;
    let mut cfg = load_simulator_local_config(config_path)?;
    cfg.schema_version = SCHEMA_VERSION.to_string();
    if real.is_dir() {
        match load_project_config(
            &real,
            LoadProjectConfigOptions {
                allow_missing: false,
                search_parents: false,
            },
        ) {
            Ok(project) => {
                let sid = project.config.project_id.clone();
                if let Some(req_id) = dependency_id {
                    if req_id != sid {
                        return Err(CoreError::Message(format!(
                            "dependencyId 与源码项目 ID 不一致：{sid}"
                        )));
                    }
                }
                let runtime_path = canonicalize_clean(&project.root)?
                    .to_string_lossy()
                    .into_owned();
                cfg.sources.insert(sid.clone(), runtime_path.clone());
                cfg.projects
                    .insert(sid.clone(), project.config_path.to_string_lossy().into_owned());
                cfg.archives.remove(&sid);
                save_simulator_local_config(&cfg, config_path)?;
                Ok(json!({
                    "dependencyId": sid,
                    "kind": "project",
                    "path": runtime_path,
                    "readOnly": false,
                }))
            }
            Err(CoreError::NotFound(_)) => {
                let req_id = dependency_id.ok_or_else(|| {
                    CoreError::Message("工作目录模组必须显式提供 dependencyId".to_string())
                })?;
                let runtime_path = real.to_string_lossy().into_owned();
                cfg.sources.insert(req_id.to_string(), runtime_path.clone());
                cfg.projects.remove(req_id);
                cfg.archives.remove(req_id);
                save_simulator_local_config(&cfg, config_path)?;
                Ok(json!({
                    "dependencyId": req_id,
                    "kind": "workdir",
                    "path": runtime_path,
                    "readOnly": true,
                }))
            }
            Err(e) => Err(e),
        }
    } else {
        Err(CoreError::Message(format!(
            "模组来源必须是目录：{}",
            source.display()
        )))
    }
}

pub fn list_simulator_sessions(project_path: &Path) -> Result<Vec<SimulatorSessionRegistration>, CoreError> {
    let loaded = load_project_config(
        project_path,
        LoadProjectConfigOptions {
            allow_missing: true,
            search_parents: true,
        },
    )?;
    let sessions_dir = loaded.root.join(".rwmod").join("simulator").join("sessions");
    if !sessions_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut sessions = Vec::new();
    for entry in std::fs::read_dir(&sessions_dir)? {
        let entry = entry?;
        if entry.path().extension().and_then(|s| s.to_str()) == Some("json") {
            if let Ok(raw) = std::fs::read_to_string(entry.path()) {
                if let Ok(reg) = serde_json::from_str::<SimulatorSessionRegistration>(&raw) {
                    sessions.push(reg);
                }
            }
        }
    }
    Ok(sessions)
}

/// 向正在运行的原版 Java `rwmod-simulator` TCP 会话发送握手 + 单条协议请求。
pub fn execute_simulator_operation(
    registration: &SimulatorSessionRegistration,
    operation: &str,
    payload: Value,
    timeout_ms: u64,
) -> Result<Value, CoreError> {
    let addr = format!("{}:{}", registration.host, registration.port);
    let mut stream = TcpStream::connect(&addr)?;
    let timeout = Duration::from_millis(timeout_ms);
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.set_nodelay(true)?;

    let mut reader = BufReader::new(stream.try_clone()?);
    let send_recv = |stream: &mut TcpStream,
                     reader: &mut BufReader<TcpStream>,
                     kind: &str,
                     body: Value|
     -> Result<Value, CoreError> {
        let req = SimulatorWireRequest {
            id: Uuid::new_v4().to_string(),
            kind: kind.to_string(),
            session_id: registration.session_id.clone(),
            token: registration.token.clone(),
            protocol_version: SIMULATOR_PROTOCOL_VERSION.to_string(),
            schema_hash: registration.schema_hash.clone(),
            payload: body,
        };
        let line = format!("{}\n", serde_json::to_string(&req)?);
        stream.write_all(line.as_bytes())?;
        stream.flush()?;

        let mut resp_line = String::new();
        let n = reader.read_line(&mut resp_line)?;
        if n == 0 {
            return Err(CoreError::Message("simulator_connection_closed".to_string()));
        }
        if resp_line.len() > SIMULATOR_MAX_FRAME_BYTES {
            return Err(CoreError::Message("simulator_frame_too_large".to_string()));
        }
        let resp: SimulatorWireResponse = serde_json::from_str(resp_line.trim())?;
        if resp.ok {
            Ok(resp.result.unwrap_or(Value::Null))
        } else {
            Err(CoreError::Message(format!(
                "仿真器返回错误：{}",
                resp.error.unwrap_or(Value::Null)
            )))
        }
    };

    let _ = send_recv(&mut stream, &mut reader, "handshake", json!({}))?;
    send_recv(&mut stream, &mut reader, operation, payload)
}
