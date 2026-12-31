//! 工作区和便携运行时共用的 Rust 内核绑定。
use napi::bindgen_prelude::*;
use napi_derive::napi;
use rwmod_core::{self as core, EffectiveIndex, EffectiveLookups, IndexedConfigFile, ProjectIndex};
use rwmod_parser::parse_rwmod;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

fn error(e: impl std::fmt::Display) -> Error {
    Error::from_reason(e.to_string())
}

fn encode(v: &impl serde::Serialize) -> Result<String> {
    serde_json::to_string(v).map_err(error)
}

#[napi]
pub struct NativeKnowledge(Option<rwmod_kb::KnowledgeStore>);

impl NativeKnowledge {
    fn store(&self) -> Result<&rwmod_kb::KnowledgeStore> {
        self.0.as_ref().ok_or_else(|| error("知识索引已关闭"))
    }
}

#[napi]
impl NativeKnowledge {
    #[napi(constructor)]
    pub fn new(path: String, check: bool) -> Result<Self> {
        let store = rwmod_kb::KnowledgeStore::open(std::path::Path::new(&path)).map_err(error)?;
        if check && !store.quick_check().map_err(error)? {
            return Err(error("数据库完整性校验失败"));
        }
        Ok(Self(Some(store)))
    }
    #[napi]
    pub fn version(&self) -> Result<i64> {
        self.store()?.data_version().map_err(error)
    }
    #[napi]
    pub fn query(&self, input: String) -> Result<String> {
        let query = serde_json::from_str(&input).map_err(error)?;
        encode(&self.store()?.query(query).map_err(error)?)
    }
    #[napi]
    pub fn facts(&self, identifiers: Vec<String>) -> Result<String> {
        encode(
            &self
                .store()?
                .facts_by_identifiers::<serde_json::Value>(&identifiers)
                .map_err(error)?,
        )
    }
    #[napi]
    pub fn close(&mut self) {
        self.0.take();
    }
}

#[napi]
pub fn parse_document(source: Uint8Array) -> String {
    let doc = parse_rwmod(&source);
    json!({
        "nodes": doc.nodes, "hasBom": doc.has_bom,
        "predominantLineEnding": doc.predominant_line_ending, "issues": doc.issues,
    })
    .to_string()
}

#[napi]
pub fn asset_metadata(source: Uint8Array) -> Result<Option<String>> {
    core::parse_asset_visual_metadata(&source)
        .as_ref()
        .map(encode)
        .transpose()
}

#[napi(object)]
pub struct SourceFile {
    pub path: String,
    pub content_hash: String,
    pub source: Uint8Array,
}

#[napi]
pub struct NativeProject {
    index: Arc<ProjectIndex>,
    bytes_read: usize,
    effective: HashMap<String, core::EffectiveResult>,
    pages: core::ReferencePages,
}

#[napi]
impl NativeProject {
    #[napi(constructor)]
    pub fn new(config: String, files: Vec<SourceFile>, assets: String) -> Result<Self> {
        let config: rwmod_schema::ProjectConfig = serde_json::from_str(&config).map_err(error)?;
        let config_files = files
            .into_iter()
            .map(|file| IndexedConfigFile {
                absolute_path: file.path.clone().into(),
                path: file.path,
                size: file.source.len(),
                content_hash: file.content_hash,
                document: parse_rwmod(&file.source),
            })
            .collect();
        Ok(Self {
            bytes_read: 0,
            index: Arc::new(ProjectIndex {
                config,
                config_files,
                assets: serde_json::from_str(&assets).map_err(error)?,
                config_path: Default::default(),
                root: Default::default(),
                project_hash: String::new(),
                symbols: vec![],
                references: vec![],
                diagnostics: vec![],
            }),
            effective: HashMap::new(),
            pages: Default::default(),
        })
    }

    #[napi]
    pub fn commit(&self, id: String, changes: Vec<Overlay>) -> Result<()> {
        let overlay = changes
            .into_iter()
            .map(|entry| (entry.path, entry.source.map(|b| b.to_vec())))
            .collect();
        core::commit_prepared(&self.index, &id, &overlay).map_err(error)
    }

    #[napi]
    pub fn info(&self) -> String {
        let i = &self.index;
        let files:Vec<_>=i.config_files.iter().map(|f| json!({"path":f.path,"absolutePath":f.absolute_path,"size":f.size,"contentHash":f.content_hash})).collect();
        json!({"projectHash":i.project_hash,"root":i.root,"configFiles":files,"assets":i.assets,"bytesRead":self.bytes_read}).to_string()
    }

    #[napi]
    pub fn records(&self, field: String) -> Result<String> {
        match field.as_str() {
            "symbols" => encode(&self.index.symbols),
            "references" => encode(&self.index.references),
            "diagnostics" => encode(&self.index.diagnostics),
            _ => Err(error("未知快照字段")),
        }
    }

    #[napi]
    pub fn document(&self, n: u32) -> Result<Document> {
        let d = &self
            .index
            .config_files
            .get(n as usize)
            .ok_or_else(|| error("快照文件下标越界"))?
            .document;
        Ok(Document{ source:d.source.clone().into(), metadata:json!({
            "nodes":d.nodes,"hasBom":d.has_bom,"predominantLineEnding":d.predominant_line_ending,"issues":d.issues
        }).to_string() })
    }

    #[napi]
    pub fn symbols(&self) -> Result<String> {
        encode(&core::build_symbols(
            &self.index.config_files,
            &self.index.assets,
        ))
    }

    #[napi]
    pub fn inheritance(&mut self) -> Result<String> {
        Arc::make_mut(&mut self.index).references =
            core::file_inheritance(&self.index.config, &self.index.config_files);
        encode(&self.index.references)
    }

    #[napi]
    pub fn analyze(&mut self, orphans: bool) -> Result<String> {
        let i = Arc::make_mut(&mut self.index);
        let facts = core::analyze_project(&i.config, &i.config_files, &i.assets, orphans);
        i.symbols = facts.symbols;
        i.references = facts.references;
        i.diagnostics = facts.diagnostics;
        self.effective = facts.effective_by_entry;
        encode(&(&i.symbols, &i.references, &i.diagnostics))
    }

    #[napi]
    pub fn resolve(&self, path: String) -> Result<String> {
        if let Some(entry) = self.effective.get(&core::path_key(&path)) {
            return encode(entry);
        }
        let i = &self.index;
        let view = EffectiveIndex {
            config: &i.config,
            config_files: &i.config_files,
            references: &i.references,
        };
        encode(
            &core::resolve_effective(&view, &EffectiveLookups::build(&view), &path, None)
                .map_err(error)?,
        )
    }

    #[napi]
    pub fn visual(&self, path: String, tile: f64, scale: f64, limit: u32) -> Result<String> {
        encode(
            &core::describe_asset_visual(&self.index, &path, tile, scale, limit as usize)
                .map_err(error)?,
        )
    }

    #[napi]
    pub fn unit_actions(&self, query: String) -> Result<String> {
        let q = serde_json::from_str(&query).map_err(error)?;
        encode(&core::query_project_unit_actions(&self.index, &q).map_err(error)?)
    }

    #[napi]
    pub fn complete(
        &mut self,
        hash: String,
        diagnostics: String,
        symbols: Option<String>,
        references: Option<String>,
    ) -> Result<()> {
        if let Some(input) = symbols {
            Arc::make_mut(&mut self.index).symbols = serde_json::from_str(&input).map_err(error)?;
        }
        if let Some(input) = references {
            Arc::make_mut(&mut self.index).references =
                serde_json::from_str(&input).map_err(error)?;
        }
        self.pages = Default::default();
        Arc::make_mut(&mut self.index).project_hash = hash;
        Arc::make_mut(&mut self.index).diagnostics =
            serde_json::from_str(&diagnostics).map_err(error)?;
        Ok(())
    }

    #[napi]
    pub fn query(&mut self, kind: String, args: String) -> Result<String> {
        let i = &self.index;
        let value = match kind.as_str() {
            "summary" => return Ok(core::project_summary(i).to_string()),
            "impact" => core::query_impact(i, &serde_json::from_str(&args).map_err(error)?),
            "symbols" => core::query_symbols(i, serde_json::from_str(&args).map_err(error)?),
            "references" => self
                .pages
                .query(i, serde_json::from_str(&args).map_err(error)?),
            "diagnostics" => {
                core::query_diagnostics(i, serde_json::from_str(&args).map_err(error)?)
            }
            "assets" => core::query_assets(i, serde_json::from_str(&args).map_err(error)?),
            _ => return Err(error("未知项目查询")),
        }
        .map_err(error)?;
        encode(&value)
    }

    #[napi]
    pub fn batch(&self, requests: String) -> Result<String> {
        encode(
            &core::query_batch(
                &self.index,
                &serde_json::from_str(&requests).map_err(error)?,
            )
            .map_err(error)?,
        )
    }

    #[napi]
    pub fn timing(
        &self,
        query: String,
        paths: Option<Vec<String>>,
        limit: u32,
        offset: u32,
    ) -> Result<String> {
        let q = serde_json::from_str(&query).map_err(error)?;
        let mut value = core::query_project_action_timing(
            &self.index,
            &q,
            paths.as_deref(),
            limit as usize,
            offset as usize,
        )
        .map_err(error)?;
        if value["timing"]["hasMore"] == true {
            value["timing"]["nextOffset"] = json!(offset + limit);
        }
        encode(&value)
    }

    #[napi]
    pub fn diff(&self, other: &NativeProject) -> Result<String> {
        encode(&core::diff_project_indexes(&self.index, &other.index).map_err(error)?)
    }
}

#[napi(object)]
pub struct Document {
    pub source: Uint8Array,
    pub metadata: String,
}

#[napi(object)]
pub struct Overlay {
    pub path: String,
    pub source: Option<Uint8Array>,
}

pub struct Scan {
    loaded: core::LoadedProjectConfig,
    options: core::ScanOptions,
    overlay: HashMap<String, Option<Vec<u8>>>,
    mode: core::ScanMode,
    baseline: Option<Arc<ProjectIndex>>,
}

impl napi::Task for Scan {
    type Output = (ProjectIndex, usize);
    type JsValue = NativeProject;

    fn compute(&mut self) -> Result<Self::Output> {
        core::scan_loaded(
            self.loaded.clone(),
            self.options,
            Some(&self.overlay),
            self.mode,
            self.baseline.as_deref(),
        )
        .map_err(error)
    }
    fn resolve(
        &mut self,
        _env: napi::Env,
        (index, bytes_read): Self::Output,
    ) -> Result<NativeProject> {
        Ok(NativeProject {
            index: Arc::new(index),
            bytes_read,
            effective: HashMap::new(),
            pages: Default::default(),
        })
    }
}

#[napi]
pub fn scan(
    config: String,
    path: String,
    root: String,
    mode: String,
    orphans: bool,
    changes: Vec<Overlay>,
    previous: Option<&NativeProject>,
    signal: Option<AbortSignal>,
) -> Result<AsyncTask<Scan>> {
    let mode = match mode.as_str() {
        "all" => core::ScanMode::Full,
        "hash" => core::ScanMode::Hash,
        "inheritance" => core::ScanMode::Inheritance,
        "config" => core::ScanMode::Config,
        _ => return Err(error("未知快照模式")),
    };
    let config: rwmod_schema::ProjectConfig = serde_json::from_str(&config).map_err(error)?;
    config.validate().map_err(error)?;
    let loaded = core::LoadedProjectConfig {
        config,
        config_path: path.into(),
        root: root.into(),
        project_root: Default::default(),
        configured: true,
        initialized: None,
    };
    let mut overlay = HashMap::new();
    for entry in changes {
        let key = core::normalize_relative_path(&entry.path).map_err(error)?;
        if key != entry.path || key == "." {
            return Err(error("候选文件路径必须是规范的模组内相对路径"));
        }
        overlay.insert(key, entry.source.map(|b| b.to_vec()));
    }
    let task = Scan {
        loaded,
        options: core::ScanOptions {
            include_orphan_asset_diagnostics: orphans,
        },
        overlay,
        mode,
        baseline: previous.map(|p| Arc::clone(&p.index)),
    };
    Ok(AsyncTask::with_optional_signal(task, signal))
}

#[napi]
pub fn pack_project(path: String, output: Option<String>) -> Result<String> {
    encode(&core::pack_project(std::path::Path::new(&path), output.as_deref()).map_err(error)?)
}

#[napi]
pub fn simulator_input(path: String, directory: bool) -> bool {
    core::is_simulator_runtime_input(&path, directory)
}

#[napi(object)]
pub struct Replacement {
    pub start_byte: u32,
    pub end_byte: u32,
    pub content: Uint8Array,
}

#[napi]
pub fn apply_edits(source: Uint8Array, edits: Vec<Replacement>) -> Result<Uint8Array> {
    let edits: Vec<_> = edits
        .into_iter()
        .map(|e| {
            rwmod_parser::TextEdit::new(
                rwmod_parser::ByteSpan::new(e.start_byte as usize, e.end_byte as usize),
                e.content.to_vec(),
            )
        })
        .collect();
    Ok(rwmod_parser::apply_text_edits(&source, &edits)
        .map_err(error)?
        .into())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selector {
    #[serde(flatten)]
    input: rwmod_schema::SectionInput,
    #[serde(default)]
    key: String,
    occurrence: Option<usize>,
    #[serde(default)]
    case_sensitive: bool,
}

#[napi]
pub fn create_unit_source(template: Uint8Array, name: String, properties: String) -> Result<Uint8Array> {
    let fields = serde_json::from_str(&properties).map_err(error)?;
    Ok(core::create_unit_source(&template, &name, &fields).map_err(error)?.into())
}

#[napi]
pub fn config_edits(
    source: Uint8Array,
    op: String,
    selector: String,
    value: Option<String>,
) -> Result<String> {
    let q: Selector = serde_json::from_str(&selector).map_err(error)?;
    let document = parse_rwmod(&source);
    let selector = rwmod_parser::PropertySelector {
        section: &q.input.section,
        key: &q.key,
        occurrence: q.occurrence,
        section_occurrence: q.input.section_occurrence,
        case_sensitive: q.case_sensitive,
    };
    let edits = match op.as_str() {
        "create" => core::create_section_edit(&document, &q.input)
            .map_err(error)?
            .into_iter()
            .collect(),
        "set" => vec![rwmod_parser::set_property_edit(
            &document,
            &selector,
            value.as_deref().ok_or_else(|| error("缺少属性值"))?,
        )
        .map_err(error)?],
        "remove" => vec![rwmod_parser::remove_property_edit(&document, &selector).map_err(error)?],
        "empty" => {
            vec![
                rwmod_parser::remove_empty_section_edit(&document, &q.input.section)
                    .map_err(error)?,
            ]
        }
        "rename" => rwmod_parser::rename_section_edits(
            &document,
            &q.input.section,
            value.as_deref().ok_or_else(|| error("缺少新节名"))?,
            q.input.section_occurrence,
        ).map_err(error)?,
        "section" => rwmod_parser::remove_section_edits(
            &document,
            &q.input.section,
            q.input.section_occurrence,
            value.as_deref() == Some("keep"),
        )
        .map_err(error)?,
        _ => return Err(error("未知文本操作")),
    };
    let result:Vec<_>=edits.into_iter().map(|e|json!({"range":e.range,"newText":String::from_utf8(e.new_bytes).expect("属性编辑生成 UTF-8")})).collect();
    encode(&result)
}
