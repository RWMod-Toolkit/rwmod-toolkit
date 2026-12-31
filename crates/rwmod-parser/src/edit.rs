//! 字节偏移精确编辑与无损渲染。

use crate::types::{
    ByteSpan, CstNode, LineEnding, ParseEditError, PropertySelector, RwmodDocument, TextEdit,
};

pub fn apply_text_edits(source: &[u8], edits: &[TextEdit]) -> Result<Vec<u8>, ParseEditError> {
    let mut ordered: Vec<&TextEdit> = edits.iter().collect();
    ordered.sort_by_key(|e| e.range.start_byte);

    let mut previous_end = 0usize;
    let mut output_len: isize = source.len() as isize;
    for edit in &ordered {
        if edit.range.start_byte < previous_end
            || edit.range.end_byte < edit.range.start_byte
            || edit.range.end_byte > source.len()
        {
            return Err(ParseEditError::Message(
                "文本编辑范围越界或彼此重叠".to_string(),
            ));
        }
        previous_end = edit.range.end_byte;
        output_len +=
            edit.new_bytes.len() as isize - (edit.range.end_byte - edit.range.start_byte) as isize;
    }

    let mut output = Vec::with_capacity(output_len.max(0) as usize);
    let mut source_offset = 0usize;
    for edit in ordered {
        output.extend_from_slice(&source[source_offset..edit.range.start_byte]);
        output.extend_from_slice(&edit.new_bytes);
        source_offset = edit.range.end_byte;
    }
    output.extend_from_slice(&source[source_offset..]);
    Ok(output)
}

#[inline]
fn eq_str(left: &str, right: &str, case_sensitive: bool) -> bool {
    if case_sensitive {
        left == right
    } else {
        let nfc = icu_normalizer::ComposingNormalizer::new_nfc();
        left.eq_ignore_ascii_case(right)
            || nfc.normalize(left).to_lowercase() == nfc.normalize(right).to_lowercase()
    }
}

pub fn find_properties<'a>(
    document: &'a RwmodDocument,
    selector: &PropertySelector<'_>,
) -> Vec<&'a CstNode> {
    let mut section_occ = 0usize;
    let mut in_section = false;
    let mut matched = Vec::new();
    for node in &document.nodes {
        match node {
            CstNode::Section { name, .. } => {
                in_section = eq_str(name, selector.section, selector.case_sensitive);
                if in_section {
                    section_occ += 1;
                }
            }
            CstNode::Property { key, .. } => {
                if in_section
                    && selector.section_occurrence.is_none_or(|o| o == section_occ)
                    && eq_str(key, selector.key, selector.case_sensitive)
                {
                    matched.push(node);
                }
            }
            _ => {}
        }
    }
    matched
}

fn find_section_index(document: &RwmodDocument, selector: &PropertySelector<'_>) -> Option<usize> {
    let target_occ = selector.section_occurrence.unwrap_or(1);
    let mut seen = 0usize;
    for (idx, node) in document.nodes.iter().enumerate() {
        if let CstNode::Section { name, .. } = node {
            if eq_str(name, selector.section, selector.case_sensitive) {
                seen += 1;
                if seen == target_occ {
                    return Some(idx);
                }
            }
        }
    }
    None
}

fn section_insertion_byte(document: &RwmodDocument, section_index: usize) -> usize {
    for node in &document.nodes[section_index + 1..] {
        if matches!(node, CstNode::Section { .. }) {
            return node.base().range.start_byte;
        }
    }
    document.source.len()
}

fn property_style(document: &RwmodDocument, section_index: usize, end_byte: usize) -> char {
    let section_start = document.nodes[section_index].base().range.start_byte;
    for node in &document.nodes[section_index + 1..] {
        if let CstNode::Property {
            base, separator, ..
        } = node
        {
            if base.range.start_byte > section_start && base.range.start_byte < end_byte {
                return *separator;
            }
        }
    }
    ':'
}

fn check_selector(selector: &PropertySelector<'_>) -> Result<usize, ParseEditError> {
    if selector.section_occurrence == Some(0) || selector.occurrence == Some(0) {
        return Err(ParseEditError::Message("节序号和属性序号从 1 开始".into()));
    }
    let key = selector.key;
    if selector.section.trim().is_empty()
        || selector.section.contains("\"\"\"")
        || selector.section.contains(['\0', '\r', '\n', '[', ']'])
        || key.trim().is_empty()
        || key.trim_start().starts_with(['#', ';', '"'])
        || key.contains(['\0', '\r', '\n', '[', ']', ':', '='])
        || key.contains("\"\"\"")
    {
        return Err(ParseEditError::Message("节名或属性键无效".into()));
    }
    Ok(selector.occurrence.unwrap_or(1))
}

pub fn set_property_edit(
    document: &RwmodDocument,
    selector: &PropertySelector<'_>,
    value: &str,
) -> Result<TextEdit, ParseEditError> {
    let occurrence = check_selector(selector)?;
    let quotes = crate::parser::triple_quote_count(value);
    if value.contains('\0')
        || quotes % 2 != 0
        || (value.contains(['\r', '\n'])
            && !(value.starts_with("\"\"\"") && value.ends_with("\"\"\"") && quotes == 2))
    {
        return Err(ParseEditError::Message(
            "值不能含空字符，三引号必须成对，多行值必须使用原版三引号语法".into(),
        ));
    }
    let existing = find_properties(document, selector);
    if let Some(CstNode::Property { value_range, .. }) = existing.get(occurrence.saturating_sub(1))
    {
        return Ok(TextEdit::new(*value_range, value.as_bytes().to_vec()));
    }

    if occurrence > 1 {
        return Err(ParseEditError::Message(format!(
            "未找到属性 [{}] {} 的第 {} 次出现",
            selector.section, selector.key, occurrence
        )));
    }

    let section_idx = find_section_index(document, selector);
    if section_idx.is_none() && selector.section_occurrence.is_some() {
        return Err(ParseEditError::Message(format!(
            "未找到节 [{}] 的第 {} 次出现",
            selector.section,
            selector.section_occurrence.unwrap()
        )));
    }

    let eol = document.predominant_line_ending.as_str();
    let Some(section_idx) = section_idx else {
        let len = document.source.len();
        let start = if document.has_bom { 3 } else { 0 };
        let needs_leading_eol =
            len > start && !matches!(document.source.last(), Some(b'\r' | b'\n'));
        let prefix = if needs_leading_eol { eol } else { "" };
        let text = format!(
            "{prefix}[{}]{eol}{}:{}{eol}",
            selector.section, selector.key, value
        );
        return Ok(TextEdit::new(ByteSpan::new(len, len), text.into_bytes()));
    };

    let insertion_byte = section_insertion_byte(document, section_idx);
    let separator = property_style(document, section_idx, insertion_byte);
    let prev_node = document
        .nodes
        .iter()
        .rev()
        .find(|n| n.base().range.end_byte <= insertion_byte);
    let needs_leading_eol = prev_node.is_some_and(|n| n.base().line_ending == LineEnding::None);
    let prefix = if needs_leading_eol { eol } else { "" };
    let text = format!("{prefix}{}{separator}{value}{eol}", selector.key);
    Ok(TextEdit::new(
        ByteSpan::new(insertion_byte, insertion_byte),
        text.into_bytes(),
    ))
}

pub fn remove_property_edit(
    document: &RwmodDocument,
    selector: &PropertySelector<'_>,
) -> Result<TextEdit, ParseEditError> {
    let occurrence = check_selector(selector)?;
    let existing = find_properties(document, selector);
    let Some(node) = existing.get(occurrence.saturating_sub(1)) else {
        return Err(ParseEditError::Message(format!(
            "未找到属性 [{}] {} 的第 {} 次出现",
            selector.section, selector.key, occurrence
        )));
    };
    Ok(TextEdit::new(node.base().range, Vec::new()))
}

pub fn remove_empty_section_edit(
    document: &RwmodDocument,
    section_name: &str,
) -> Result<TextEdit, ParseEditError> {
    let sections = matching_sections(document, section_name);
    if sections.is_empty() {
        return Err(ParseEditError::Message(format!(
            "未找到节 [{section_name}]"
        )));
    }
    if sections.len() > 1 {
        return Err(ParseEditError::Message(format!(
            "节 [{section_name}] 出现多次，拒绝按名称清理"
        )));
    }
    let idx = sections[0];
    let next_idx = document.nodes[idx + 1..]
        .iter()
        .position(|n| matches!(n, CstNode::Section { .. }))
        .map(|p| idx + 1 + p);
    let body = &document.nodes[idx + 1..next_idx.unwrap_or(document.nodes.len())];
    if body.iter().any(|n| !matches!(n, CstNode::Blank { .. })) {
        return Err(ParseEditError::Message(format!(
            "节 [{section_name}] 不是空节，拒绝删除"
        )));
    }
    let end_byte = next_idx
        .map(|ni| document.nodes[ni].base().range.start_byte)
        .unwrap_or(document.source.len());
    Ok(TextEdit::new(
        ByteSpan::new(document.nodes[idx].base().range.start_byte, end_byte),
        Vec::new(),
    ))
}

pub fn matching_sections(document: &RwmodDocument, section_name: &str) -> Vec<usize> {
    document
        .nodes
        .iter()
        .enumerate()
        .filter_map(|(idx, node)| match node {
            CstNode::Section { name, .. } if eq_str(name, section_name, false) => Some(idx),
            _ => None,
        })
        .collect()
}

pub fn rename_section_edits(
    document: &RwmodDocument,
    section: &str,
    new_section: &str,
    occurrence: Option<usize>,
) -> Result<Vec<TextEdit>, ParseEditError> {
    let new_section = new_section.trim();
    if new_section.is_empty()
        || new_section.contains(['\0', '\r', '\n', '[', ']'])
        || new_section.contains("\"\"\"")
    {
        return Err(ParseEditError::Message("新节名无效".into()));
    }
    let sections = matching_sections(document, section);
    let selected = match occurrence {
        Some(n) if n > 0 && n <= sections.len() => &sections[n - 1..n],
        None if !sections.is_empty() => sections.as_slice(),
        _ => return Err(ParseEditError::Message(format!("未找到节：[{section}]"))),
    };
    if matching_sections(document, new_section)
        .iter()
        .any(|i| !selected.contains(i))
    {
        return Err(ParseEditError::Message(format!(
            "目标节已存在：[{new_section}]"
        )));
    }
    Ok(selected
        .iter()
        .map(|&i| {
            let CstNode::Section { name_range, .. } = &document.nodes[i] else {
                unreachable!()
            };
            TextEdit::new(*name_range, new_section.as_bytes().to_vec())
        })
        .collect())
}

pub fn remove_section_edits(
    document: &RwmodDocument,
    section_name: &str,
    section_occurrence: Option<usize>,
    keep_comments: bool,
) -> Result<Vec<TextEdit>, ParseEditError> {
    if section_occurrence == Some(0) {
        return Err(ParseEditError::Message("节序号从 1 开始".into()));
    }
    let sections = matching_sections(document, section_name);
    if section_occurrence.is_none() && sections.len() > 1 {
        return Err(ParseEditError::Message(format!(
            "节 [{section_name}] 出现多次，请指定节序号"
        )));
    }
    let occ = section_occurrence.unwrap_or(1);
    let Some(&start) = sections.get(occ.saturating_sub(1)) else {
        return Err(ParseEditError::Message(format!(
            "未找到节 [{section_name}] 的第 {occ} 次出现"
        )));
    };
    let next = document.nodes[start + 1..]
        .iter()
        .position(|n| matches!(n, CstNode::Section { .. }))
        .map(|p| start + 1 + p)
        .unwrap_or(document.nodes.len());
    let slice = &document.nodes[start..next];
    if !keep_comments {
        let start_byte = slice[0].base().range.start_byte;
        let end_byte = slice.last().unwrap().base().range.end_byte;
        return Ok(vec![TextEdit::new(
            ByteSpan::new(start_byte, end_byte),
            Vec::new(),
        )]);
    }
    Ok(slice
        .iter()
        .filter(|n| !matches!(n, CstNode::Comment { .. } | CstNode::Blank { .. }))
        .map(|n| TextEdit::new(n.base().range, Vec::new()))
        .collect())
}

pub fn render_document(
    document: &RwmodDocument,
    edits: &[TextEdit],
) -> Result<Vec<u8>, ParseEditError> {
    if edits.is_empty() {
        Ok(document.source.clone())
    } else {
        apply_text_edits(&document.source, edits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::parse_rwmod;

    #[test]
    fn safe_property_insertion_and_selection() {
        for prefix in ["", "\u{feff}"] {
            let doc = parse_rwmod(prefix.as_bytes());
            let edit =
                set_property_edit(&doc, &PropertySelector::new("core", "name"), "A").unwrap();
            assert_eq!(
                render_document(&doc, &[edit]).unwrap(),
                format!("{prefix}[core]\nname:A\n").as_bytes()
            );
        }
        for ending in ["#", ";", "x"] {
            let doc = parse_rwmod(format!("[core]\nname:A\n{ending}").as_bytes());
            let selector = PropertySelector::new("attack", "maxAttackRange");
            let edit = set_property_edit(&doc, &selector, "35").unwrap();
            let updated = parse_rwmod(&render_document(&doc, &[edit]).unwrap());
            assert_eq!(find_properties(&updated, &selector).len(), 1);
        }
        let doc = parse_rwmod(b"[core]\nname:A");
        for key in ["k\nx", "foo:bar", "#key", "[bad]"] {
            assert!(set_property_edit(&doc, &PropertySelector::new("core", key), "1").is_err());
        }
        let mut selector = PropertySelector::new("core", "name");
        assert!(set_property_edit(&doc, &selector, "\"\"\"a\"\"\"\nk:1\n\"\"\"b\"\"\"").is_err());
        selector.occurrence = Some(0);
        assert!(remove_property_edit(&doc, &selector).is_err());
        assert!(set_property_edit(&doc, &selector, "B").is_err());
        assert!(remove_section_edits(&doc, "core", Some(0), false).is_err());
    }

    #[test]
    fn comment_section_respects_multiline_blocks() {
        for opener in ["\"\"\"", "text:\"\"\""] {
            let source = format!("[comment_notes]\n{opener}\n[hiddenAction_disabled]\ntext:disabled\n\"\"\"\n[action_live]\ntext:ok");
            let doc = parse_rwmod(source.as_bytes());
            assert!(matching_sections(&doc, "hiddenAction_disabled").is_empty());
            assert_eq!(matching_sections(&doc, "action_live").len(), 1);
            assert_eq!(render_document(&doc, &[]).unwrap(), source.as_bytes());
        }
    }

    #[test]
    fn rename_repeated_sections_without_merging_unrelated_sections() {
        let raw = "\u{feff}[甲]\r\nx:1\r\n[甲]\r\ny:2\r\n[乙]";
        let doc = parse_rwmod(raw.as_bytes());
        let rename = |name, n| rename_section_edits(&doc, "甲", name, n);
        assert!(rename("乙", None).is_err());
        assert!(rename("新]\n[乙", None).is_err());
        assert!(rename("新", Some(0)).is_err());
        assert_eq!(
            render_document(&doc, &rename("新", None).unwrap()).unwrap(),
            raw.replace('甲', "新").as_bytes()
        );
        assert_eq!(
            render_document(&doc, &rename("新", Some(2)).unwrap()).unwrap(),
            raw.replace("\n[甲]", "\n[新]").as_bytes()
        );
    }

    #[test]
    fn lossless_roundtrip_and_targeted_edit() {
        let raw = "\u{feff}[core]\r\n# 注释\r\nname: 坦克\r\nmaxHp: 500\r\n";
        let doc = parse_rwmod(raw.as_bytes());
        assert!(doc.has_bom);
        assert_eq!(doc.predominant_line_ending, LineEnding::CrLf);
        assert!(doc.issues.is_empty());

        let edit =
            set_property_edit(&doc, &PropertySelector::new("core", "maxHp"), "1200").expect("edit");
        let updated = render_document(&doc, &[edit]).expect("render");
        assert_eq!(
            String::from_utf8(updated).unwrap(),
            "\u{feff}[core]\r\n# 注释\r\nname: 坦克\r\nmaxHp: 1200\r\n"
        );
    }

    #[test]
    fn multiline_triple_quote_and_disabled_block() {
        let raw = "[core]\ndisplayDescription: \"\"\"第一行\n第二行\"\"\"\n\"\"\"\nnot_a_prop\n\"\"\"\nmaxHp: 100\n";
        let doc = parse_rwmod(raw.as_bytes());
        assert!(doc.issues.is_empty());
        let props = find_properties(&doc, &PropertySelector::new("core", "displayDescription"));
        assert_eq!(props.len(), 1);
        if let CstNode::Property { value, .. } = props[0] {
            assert_eq!(value, "第一行\n第二行");
        } else {
            panic!("expected property");
        }
    }
}
