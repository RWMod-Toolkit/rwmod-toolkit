//! 无损 RWMod CST 解析实现：零额外 UTF-8 重编码偏移计算，一次线性扫描完成行分割与解析。

use crate::types::{BaseNode, ByteSpan, CstNode, LineEnding, ParseIssue, RwmodDocument};

const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];

#[derive(Debug, Clone, Copy)]
struct PhysicalLine {
    start_byte: usize,
    content_end_byte: usize,
    end_byte: usize,
    line_ending: LineEnding,
    line: usize,
}

#[inline]
fn starts_with_bom(source: &[u8]) -> bool {
    source.len() >= 3 && source[..3] == UTF8_BOM
}

fn split_physical_lines(source: &[u8], content_start: usize) -> Vec<PhysicalLine> {
    let mut lines = Vec::with_capacity((source.len() / 28).max(8));
    let mut start_byte = content_start;
    let mut line = 1usize;
    let mut cursor = content_start;

    while cursor < source.len() {
        let b = source[cursor];
        if b != b'\n' && b != b'\r' {
            cursor += 1;
            continue;
        }
        let mut end_byte = cursor + 1;
        let mut line_ending = if b == b'\n' {
            LineEnding::Lf
        } else {
            LineEnding::Cr
        };
        if b == b'\r' && cursor + 1 < source.len() && source[cursor + 1] == b'\n' {
            end_byte += 1;
            cursor += 1;
            line_ending = LineEnding::CrLf;
        }
        lines.push(PhysicalLine {
            start_byte,
            content_end_byte: end_byte - line_ending.len(),
            end_byte,
            line_ending,
            line,
        });
        start_byte = end_byte;
        line += 1;
        cursor += 1;
    }

    if start_byte < source.len() || source.len() == content_start {
        lines.push(PhysicalLine {
            start_byte,
            content_end_byte: source.len(),
            end_byte: source.len(),
            line_ending: LineEnding::None,
            line,
        });
    }
    lines
}

#[inline]
fn make_base(line: PhysicalLine) -> BaseNode {
    BaseNode {
        range: ByteSpan::new(line.start_byte, line.end_byte),
        content_range: ByteSpan::new(line.start_byte, line.content_end_byte),
        line: line.line,
        line_ending: line.line_ending,
    }
}

#[inline]
fn find_separator(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b':' || b == b'=' {
            return Some(i);
        }
    }
    None
}

/// 统计不重叠的 `"""` 出现次数，与 JS `text.match(/"""/gu)?.length ?? 0` 语义完全一致。
#[inline]
fn triple_quote_count(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut count = 0usize;
    let mut i = 0usize;
    while i + 2 < bytes.len() {
        if bytes[i] == b'"' && bytes[i + 1] == b'"' && bytes[i + 2] == b'"' {
            count += 1;
            i += 3;
        } else {
            i += 1;
        }
    }
    count
}

#[inline]
fn normalized_property_value(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 6 && trimmed.starts_with("\"\"\"") && trimmed.ends_with("\"\"\"") {
        trimmed[3..trimmed.len() - 3].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn trim_byte_bounds(s: &str) -> (usize, usize) {
    let trimmed_start = s.trim_start();
    let start = s.len() - trimmed_start.len();
    let trimmed_both = trimmed_start.trim_end();
    let end = start + trimmed_both.len();
    (start, end)
}

fn parse_property(text: &str, line: PhysicalLine, section: Option<&str>) -> Option<CstNode> {
    let sep_idx = find_separator(text)?;
    let key_part = &text[..sep_idx];
    let key = key_part.trim();
    if key.is_empty() || key.contains('[') || key.contains(']') {
        return None;
    }

    let (key_rel_start, key_rel_end) = trim_byte_bounds(key_part);
    let raw_value = &text[sep_idx + 1..];
    let value = normalized_property_value(raw_value);
    let (val_start, val_end) = if raw_value.trim().is_empty() {
        (sep_idx + 1 + raw_value.len(), sep_idx + 1 + raw_value.len())
    } else {
        let (rs, re) = trim_byte_bounds(raw_value);
        (sep_idx + 1 + rs, sep_idx + 1 + re)
    };

    Some(CstNode::Property {
        base: make_base(line),
        section: section.map(str::to_string),
        key: key.to_string(),
        key_range: ByteSpan::new(
            line.start_byte + key_rel_start,
            line.start_byte + key_rel_end,
        ),
        separator: text.as_bytes()[sep_idx] as char,
        separator_range: ByteSpan::new(line.start_byte + sep_idx, line.start_byte + sep_idx + 1),
        raw_value: raw_value.to_string(),
        value,
        raw_value_range: ByteSpan::new(line.start_byte + sep_idx + 1, line.content_end_byte),
        value_range: ByteSpan::new(line.start_byte + val_start, line.start_byte + val_end),
    })
}

fn line_ending_preference(lines: &[PhysicalLine]) -> LineEnding {
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut cr = 0usize;
    let mut first = LineEnding::None;
    for line in lines {
        if line.line_ending != LineEnding::None && first == LineEnding::None {
            first = line.line_ending;
        }
        match line.line_ending {
            LineEnding::CrLf => crlf += 1,
            LineEnding::Lf => lf += 1,
            LineEnding::Cr => cr += 1,
            LineEnding::None => {}
        }
    }
    let max = crlf.max(lf).max(cr);
    if max == 0 {
        return LineEnding::Lf;
    }
    let first_count = match first {
        LineEnding::CrLf => crlf,
        LineEnding::Lf => lf,
        LineEnding::Cr => cr,
        LineEnding::None => 0,
    };
    if first != LineEnding::None && first_count == max {
        return first;
    }
    if crlf == max {
        LineEnding::CrLf
    } else if lf == max {
        LineEnding::Lf
    } else {
        LineEnding::Cr
    }
}

pub fn parse_rwmod(source: &[u8]) -> RwmodDocument {
    let has_bom = starts_with_bom(source);
    let lines = split_physical_lines(source, if has_bom { 3 } else { 0 });
    let mut nodes = Vec::with_capacity(lines.len());
    let mut issues = Vec::new();
    let mut current_section: Option<String> = None;
    let mut in_disabled_block = false;

    let mut line_index = 0usize;
    while line_index < lines.len() {
        let line = lines[line_index];
        let slice = &source[line.start_byte..line.content_end_byte];
        let text = match std::str::from_utf8(slice) {
            Ok(t) => t,
            Err(_) => {
                issues.push(ParseIssue {
                    code: "RWPARSE001",
                    severity: "error",
                    message: "文件包含无效 UTF-8 字节序列".to_string(),
                    line: line.line,
                    range: ByteSpan::new(line.start_byte, line.content_end_byte),
                });
                nodes.push(CstNode::Raw {
                    base: make_base(line),
                    text: String::new(),
                });
                line_index += 1;
                continue;
            }
        };

        let trimmed = text.trim();
        if in_disabled_block {
            nodes.push(CstNode::Raw {
                base: make_base(line),
                text: text.to_string(),
            });
            if triple_quote_count(text) % 2 == 1 {
                in_disabled_block = false;
            }
            line_index += 1;
            continue;
        }

        if trimmed.is_empty() {
            nodes.push(CstNode::Blank {
                base: make_base(line),
            });
            line_index += 1;
            continue;
        }

        let leading_ws = text.len() - text.trim_start().len();
        let rest = &text[leading_ws..];
        let first_char = rest.chars().next().unwrap();
        if first_char == '#' || first_char == ';' {
            nodes.push(CstNode::Comment {
                base: make_base(line),
                marker: first_char,
                text: rest[first_char.len_utf8()..].to_string(),
            });
            line_index += 1;
            continue;
        }

        if trimmed.starts_with('[') {
            // 匹配 ^(\s*)\[([^\]\r\n]+)\](\s*)$
            let mut valid_section = None;
            if let Some(after_open) = rest.strip_prefix('[') {
                if let Some(close_pos) = after_open.find(']') {
                    let raw_name = &after_open[..close_pos];
                    let trailing = &after_open[close_pos + 1..];
                    if !raw_name.is_empty()
                        && !raw_name.contains('\r')
                        && !raw_name.contains('\n')
                        && trailing.trim().is_empty()
                    {
                        let open_bracket_byte = leading_ws + 1;
                        let (ns, ne) = trim_byte_bounds(raw_name);
                        valid_section = Some((
                            raw_name.trim().to_string(),
                            ByteSpan::new(
                                line.start_byte + open_bracket_byte + ns,
                                line.start_byte + open_bracket_byte + ne,
                            ),
                        ));
                    }
                }
            }
            match valid_section {
                None => {
                    issues.push(ParseIssue {
                        code: "RWPARSE002",
                        severity: "error",
                        message: "节标题缺少右方括号或包含尾随内容".to_string(),
                        line: line.line,
                        range: ByteSpan::new(line.start_byte, line.content_end_byte),
                    });
                    nodes.push(CstNode::Raw {
                        base: make_base(line),
                        text: text.to_string(),
                    });
                }
                Some((section_name, name_range)) => {
                    current_section = Some(section_name.clone());
                    nodes.push(CstNode::Section {
                        base: make_base(line),
                        name: section_name,
                        name_range,
                    });
                }
            }
            line_index += 1;
            continue;
        }

        if current_section
            .as_deref()
            .is_some_and(|s| s.to_ascii_lowercase().starts_with("comment_"))
        {
            nodes.push(CstNode::Raw {
                base: make_base(line),
                text: text.to_string(),
            });
            line_index += 1;
            continue;
        }

        if trimmed.starts_with("\"\"\"") {
            nodes.push(CstNode::Raw {
                base: make_base(line),
                text: text.to_string(),
            });
            in_disabled_block = triple_quote_count(text) % 2 == 1;
            line_index += 1;
            continue;
        }

        if let Some(prop) = parse_property(text, line, current_section.as_deref()) {
            let raw_val_quotes = match &prop {
                CstNode::Property { raw_value, .. } => triple_quote_count(raw_value),
                _ => 0,
            };
            if raw_val_quotes % 2 == 1 {
                let mut end_index = line_index + 1;
                let mut quote_count = raw_val_quotes;
                let mut closed = false;
                while end_index < lines.len() {
                    let end_line = lines[end_index];
                    let Ok(end_text) =
                        std::str::from_utf8(&source[end_line.start_byte..end_line.content_end_byte])
                    else {
                        break;
                    };
                    quote_count += triple_quote_count(end_text);
                    if quote_count % 2 == 0 {
                        let multiline_line = PhysicalLine {
                            start_byte: line.start_byte,
                            content_end_byte: end_line.content_end_byte,
                            end_byte: end_line.end_byte,
                            line_ending: end_line.line_ending,
                            line: line.line,
                        };
                        if let Ok(multiline_text) =
                            std::str::from_utf8(&source[line.start_byte..end_line.content_end_byte])
                        {
                            if let Some(multi_prop) = parse_property(
                                multiline_text,
                                multiline_line,
                                current_section.as_deref(),
                            ) {
                                nodes.push(multi_prop);
                                line_index = end_index + 1;
                                closed = true;
                                break;
                            }
                        }
                        break;
                    }
                    end_index += 1;
                }
                if closed {
                    continue;
                }
            }
            nodes.push(prop);
            line_index += 1;
            continue;
        }

        issues.push(ParseIssue {
            code: "RWPARSE003",
            severity: "error",
            message: "属性行缺少冒号或等号分隔符".to_string(),
            line: line.line,
            range: ByteSpan::new(line.start_byte, line.content_end_byte),
        });
        nodes.push(CstNode::Raw {
            base: make_base(line),
            text: text.to_string(),
        });
        line_index += 1;
    }

    RwmodDocument {
        source: source.to_vec(),
        has_bom,
        predominant_line_ending: line_ending_preference(&lines),
        nodes,
        issues,
    }
}
