//! 以声明的文件和字节位置反查可加载单位，避免同名属性或同值覆盖造成误判。
use super::*;
use crate::{is_loadable_entry, resolve_effective, EffectiveIndex, EffectiveLookups};
use rwmod_parser::CstNode;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    path: String,
    section: String,
    key: String,
    line: Option<usize>,
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

struct Matches {
    source: Value,
    offset: usize,
    limit: usize,
    items: Vec<Value>,
    units: usize,
    active: usize,
    overridden: usize,
    ignored: usize,
}

impl Matches {
    fn finish(self) -> Value {
        let mut result = page(
            self.active + self.overridden + self.ignored,
            self.offset,
            self.items,
        );
        result["declaration"] = self.source;
        result["unitCount"] = json!(self.units);
        result["activeCount"] = json!(self.active);
        result["overriddenCount"] = json!(self.overridden);
        result["ignoredCount"] = json!(self.ignored);
        result
    }
}

fn request(raw: &Value) -> Result<Request, CoreError> {
    let mut fields = raw.clone();
    if let Some(object) = fields.as_object_mut() {
        object.remove("op");
    }
    let mut q: Request = serde_json::from_value(fields)?;
    validate_page(q.limit.unwrap_or(10), q.offset)?;
    q.section = q.section.trim().to_owned();
    q.key = q.key.trim().to_owned();
    if q.path.encode_utf16().count() > 4096
        || q.line.is_some_and(|n| n == 0 || n > i32::MAX as usize)
        || [&q.section, &q.key]
            .iter()
            .any(|s| s.is_empty() || s.encode_utf16().count() > 512)
    {
        return Err(CoreError::Message(
            "impact 需要有效的 path、section 和 key，行号从 1 开始".into(),
        ));
    }
    Ok(q)
}

// 一批中的所有来源和分页共用一次展开，只保留请求页的数据。
pub(super) fn collect(
    view: &EffectiveIndex,
    lookups: &EffectiveLookups,
    list: &[Value],
) -> Result<Vec<Value>, CoreError> {
    // 每批最多 32 条请求，按请求位置去重同一节和同一单位。
    let mut requests = Vec::new();
    let mut selected: HashMap<(&str, usize), Vec<usize>> = HashMap::new();
    for raw in list.iter().filter(|r| r["op"] == "impact") {
        let q = request(raw)?;
        let file = lookups
            .files
            .get(&query_path(&q.path)?)
            .ok_or_else(|| CoreError::NotFound(format!("找不到配置文件：{}", q.path)))?;
        let mut hits = Vec::new();
        for node in &file.document.nodes {
            if let CstNode::Property {
                section: Some(section),
                key,
                base,
                value_range,
                raw_value,
                ..
            } = node
            {
                if *section == q.section && *key == q.key && q.line.is_none_or(|n| n == base.line) {
                    hits.push((base.line, value_range, raw_value.trim()));
                }
            }
        }
        let [(line, range, raw_value)] = hits.as_slice() else {
            let label = format!("{} [{}] {}", file.path, q.section, q.key);
            return Err(if hits.is_empty() {
                CoreError::NotFound(format!(
                    "找不到本地声明：{label}，请先用 effective 核对来源和行号"
                ))
            } else {
                CoreError::Message(format!(
                    "{label} 出现多次，请指定 line，候选行：{}",
                    hits.iter()
                        .map(|h| h.0.to_string())
                        .collect::<Vec<_>>()
                        .join("、")
                ))
            });
        };
        selected
            .entry((&file.path, range.start_byte))
            .or_default()
            .push(requests.len());
        let source = json!({"path":file.path,"section":q.section,"key":q.key,"line":line,"range":range,"rawValue":raw_value});
        requests.push(Matches {
            source,
            offset: q.offset,
            limit: q.limit.unwrap_or(10),
            items: vec![],
            units: 0,
            active: 0,
            overridden: 0,
            ignored: 0,
        });
    }
    if requests.is_empty() {
        return Ok(vec![]);
    }
    // 从候选声明反向遍历继承关系，避免展开无关单位。
    let mut children: HashMap<String, Vec<&str>> = HashMap::new();
    for (child, parents) in &lookups.parents {
        for parent in parents {
            children.entry(path_key(parent)).or_default().push(child);
        }
    }
    for (child, parent) in &lookups.directory_templates {
        children.entry(path_key(parent)).or_default().push(child);
    }
    let mut pending: Vec<_> = selected.keys().map(|(file, _)| path_key(file)).collect();
    let mut candidates = HashSet::new();
    while let Some(key) = pending.pop() {
        if let Some(next) = children.remove(&key) {
            pending.extend(next.into_iter().map(str::to_owned));
        }
        candidates.insert(key);
    }
    for file in view
        .config_files
        .iter()
        .filter(|f| candidates.contains(&path_key(&f.path)) && is_loadable_entry(f))
    {
        let eff = resolve_effective(view, lookups, &file.path, None)?;
        let mut counted = 0u32;
        for prop in &eff.properties {
            let current = (prop.source_path.as_str(), prop.range.start_byte);
            let mut matched = 0u32;
            for source in std::iter::once(current).chain(
                prop.overridden
                    .iter()
                    .map(|p| (p.source_path.as_str(), p.range.start_byte)),
            ) {
                let Some(ids) = selected.get(&source) else {
                    continue;
                };
                for &id in ids {
                    let bit = 1u32 << id;
                    if matched & bit != 0 {
                        continue;
                    }
                    matched |= bit;
                    let result = &mut requests[id];
                    if counted & bit == 0 {
                        counted |= bit;
                        result.units += 1;
                    }
                    let index = result.active + result.overridden + result.ignored;
                    let state = if current != source {
                        result.overridden += 1;
                        "overridden"
                    } else if prop.raw_value == "IGNORE" {
                        result.ignored += 1;
                        "ignored"
                    } else {
                        result.active += 1;
                        "active"
                    };
                    if index >= result.offset && result.items.len() < result.limit {
                        result.items.push(json!({"path":file.path,"section":prop.section,"state":state,"value":prop.value,
                            "sourcePath":prop.source_path,"sourceSection":prop.source_section,"range":prop.range}));
                    }
                }
            }
        }
    }
    Ok(requests.into_iter().map(Matches::finish).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{create_default_project_config, file_inheritance, IndexedConfigFile};

    #[test]
    fn declaration_impact_counts_consumers_and_disambiguates_duplicates() {
        let config = create_default_project_config("impact");
        let files=[
            ("all-units.template", "[core]\nmass:10"),
            ("a.ini", "[core]\nname:A\ncopyFrom:base.template\n[action_copy]\n@copyFromSection:action_test"),
            ("b.ini", "[core]\nname:B\ncopyFrom:base.template\n[action_test]\naddEnergy:1"),
            ("base.template", "[action_test]\naddEnergy:0\naddEnergy:1\ntext:IGNORE"),
            ("c.ini", "[core]\nname:C\ncopyFrom:base.template\ndont_load:true"),
            ("d.ini", "[core]\nname:D\ncopyFrom:base.template\n[action_test]\n@copyFrom_skipThisSection:true"),
            ("e.ini", "[core]\nname:E\ncopyFrom:base.template\ncopyFrom:IGNORE"),
        ].into_iter().map(|(path,src)|IndexedConfigFile{
            path:path.into(),absolute_path:path.into(),content_hash:rwmod_schema::sha256_str(src),
            size:src.len(), document:rwmod_parser::parse_rwmod(src.as_bytes())
        }).collect::<Vec<_>>();
        let references = file_inheritance(&config, &files);
        let view = EffectiveIndex {
            config: &config,
            config_files: &files,
            references: &references,
        };
        let lookups = EffectiveLookups::build(&view);
        let mut query =
            json!({"op":"impact","path":"base.template","section":"action_test","key":"addEnergy"});
        let run = |requests: &[Value]| collect(&view, &lookups, requests);
        assert!(run(&[query.clone()])
            .unwrap_err()
            .to_string()
            .contains("2、3"));
        query["line"] = json!(3);
        let mut next = query.clone();
        next["limit"] = json!(1);
        next["offset"] = json!(2);
        let mut old = query.clone();
        old["line"] = json!(2);
        let ignored =
            json!({"op":"impact","path":"base.template","section":"action_test","key":"text"});
        let results = run(&[query.clone(), next, old, ignored]).unwrap();
        assert_eq!(results[0]["unitCount"], 2);
        assert_eq!(results[0]["activeCount"], 2);
        assert_eq!(results[0]["overriddenCount"], 1);
        assert_eq!(results[0]["total"], 3);
        assert_eq!(results[1]["items"][0], results[0]["items"][2]);
        assert_eq!(results[1]["items"][0]["sourcePath"], "b.ini");
        assert_eq!(results[2]["overriddenCount"], 3);
        assert_eq!(results[3]["ignoredCount"], 2);
        let directory =
            json!({"op":"impact","path":"all-units.template","section":"core","key":"mass"});
        assert_eq!(run(&[directory]).unwrap()[0]["activeCount"], 4);
        query["path"] = json!("../base.template");
        assert!(run(&[query]).is_err());
    }
}
