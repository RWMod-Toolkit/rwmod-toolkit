import { TextDecoder } from "node:util";
import type {
  ByteSpan,
  CstNode,
  LineEnding,
  ParseIssue,
  PropertyNode,
  RwmodDocument,
} from "./types.js";

const UTF8_BOM = Uint8Array.of(0xef, 0xbb, 0xbf);
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });

interface PhysicalLine {
  readonly startByte: number;
  readonly contentEndByte: number;
  readonly endByte: number;
  readonly lineEnding: LineEnding;
  readonly line: number;
}

function startsWithBom(source: Uint8Array): boolean {
  return (
    source.length >= UTF8_BOM.length &&
    source[0] === UTF8_BOM[0] &&
    source[1] === UTF8_BOM[1] &&
    source[2] === UTF8_BOM[2]
  );
}

function splitPhysicalLines(source: Uint8Array, contentStart: number): PhysicalLine[] {
  const lines: PhysicalLine[] = [];
  let startByte = contentStart;
  let line = 1;

  for (let cursor = contentStart; cursor < source.length; cursor += 1) {
    const byte = source[cursor];
    if (byte !== 0x0a && byte !== 0x0d) {
      continue;
    }

    let endByte = cursor + 1;
    let lineEnding: LineEnding = byte === 0x0a ? "\n" : "\r";
    if (byte === 0x0d && source[cursor + 1] === 0x0a) {
      endByte += 1;
      cursor += 1;
      lineEnding = "\r\n";
    }
    lines.push({ startByte, contentEndByte: endByte - lineEnding.length, endByte, lineEnding, line });
    startByte = endByte;
    line += 1;
  }

  if (startByte < source.length || source.length === contentStart) {
    lines.push({
      startByte,
      contentEndByte: source.length,
      endByte: source.length,
      lineEnding: "",
      line,
    });
  }
  return lines;
}

function byteOffset(text: string, characterOffset: number): number {
  return Buffer.byteLength(text.slice(0, characterOffset), "utf8");
}

function span(startByte: number, endByte: number): ByteSpan {
  return { startByte, endByte };
}

function makeBase(line: PhysicalLine): Pick<CstNode, "range" | "contentRange" | "line" | "lineEnding"> {
  return {
    range: span(line.startByte, line.endByte),
    contentRange: span(line.startByte, line.contentEndByte),
    line: line.line,
    lineEnding: line.lineEnding,
  };
}

function findSeparator(text: string): number {
  const colon = text.indexOf(":");
  const equals = text.indexOf("=");
  if (colon < 0) {
    return equals;
  }
  if (equals < 0) {
    return colon;
  }
  return Math.min(colon, equals);
}

function tripleQuoteCount(text: string): number {
  return text.match(/"""/gu)?.length ?? 0;
}

function normalizedPropertyValue(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"""') && trimmed.endsWith('"""')
    ? trimmed.slice(3, -3).trim()
    : trimmed;
}

function parseProperty(
  text: string,
  line: PhysicalLine,
  section: string | undefined,
): PropertyNode | undefined {
  const separatorIndex = findSeparator(text);
  if (separatorIndex < 0) {
    return undefined;
  }

  const keyPart = text.slice(0, separatorIndex);
  const key = keyPart.trim();
  if (key.length === 0 || key.includes("[") || key.includes("]")) {
    return undefined;
  }

  const keyStartCharacter = keyPart.search(/\S/u);
  const keyEndCharacter = keyPart.length - (keyPart.match(/\s*$/u)?.[0].length ?? 0);
  const rawValue = text.slice(separatorIndex + 1);
  const value = normalizedPropertyValue(rawValue);
  const leadingValueWhitespace = rawValue.search(/\S/u);
  const valueStartCharacter =
    rawValue.length === 0 || leadingValueWhitespace < 0
      ? separatorIndex + 1 + rawValue.length
      : separatorIndex + 1 + leadingValueWhitespace;
  const trailingValueWhitespace = rawValue.match(/\s*$/u)?.[0].length ?? 0;
  const valueEndCharacter = separatorIndex + 1 + rawValue.length - trailingValueWhitespace;

  return {
    ...makeBase(line),
    kind: "property",
    section,
    key,
    keyRange: span(
      line.startByte + byteOffset(text, Math.max(0, keyStartCharacter)),
      line.startByte + byteOffset(text, keyEndCharacter),
    ),
    separator: text[separatorIndex] as ":" | "=",
    separatorRange: span(
      line.startByte + byteOffset(text, separatorIndex),
      line.startByte + byteOffset(text, separatorIndex + 1),
    ),
    rawValue,
    value,
    rawValueRange: span(
      line.startByte + byteOffset(text, separatorIndex + 1),
      line.contentEndByte,
    ),
    valueRange: span(
      line.startByte + byteOffset(text, valueStartCharacter),
      line.startByte + byteOffset(text, Math.max(valueStartCharacter, valueEndCharacter)),
    ),
  };
}

function lineEndingPreference(lines: readonly PhysicalLine[]): Exclude<LineEnding, ""> {
  const counts = new Map<Exclude<LineEnding, "">, number>([
    ["\r\n", 0],
    ["\n", 0],
    ["\r", 0],
  ]);
  const firstLine = lines.find(
    (line): line is PhysicalLine & { readonly lineEnding: Exclude<LineEnding, ""> } =>
      line.lineEnding !== "",
  );
  const first = firstLine?.lineEnding;
  for (const line of lines) {
    if (line.lineEnding !== "") {
      counts.set(line.lineEnding, (counts.get(line.lineEnding) ?? 0) + 1);
    }
  }
  const max = Math.max(...counts.values());
  if (max === 0) {
    return "\n";
  }
  if (first !== undefined && counts.get(first) === max) {
    return first;
  }
  return (["\r\n", "\n", "\r"] as const).find((ending) => counts.get(ending) === max) ?? "\n";
}

export function parseRwmod(source: Uint8Array): RwmodDocument {
  const hasBom = startsWithBom(source);
  const lines = splitPhysicalLines(source, hasBom ? UTF8_BOM.length : 0);
  const nodes: CstNode[] = [];
  const issues: ParseIssue[] = [];
  let currentSection: string | undefined;
  let inDisabledBlock = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] as PhysicalLine;
    let text: string;
    try {
      text = fatalDecoder.decode(source.subarray(line.startByte, line.contentEndByte));
    } catch {
      issues.push({
        code: "RWPARSE001",
        severity: "error",
        message: "文件包含无效 UTF-8 字节序列",
        line: line.line,
        range: span(line.startByte, line.contentEndByte),
      });
      nodes.push({ ...makeBase(line), kind: "raw", text: "" });
      continue;
    }

    const trimmed = text.trim();
    if (inDisabledBlock) {
      nodes.push({ ...makeBase(line), kind: "raw", text });
      if (tripleQuoteCount(text) % 2 === 1) {
        inDisabledBlock = false;
      }
      continue;
    }

    if (trimmed.length === 0) {
      nodes.push({ ...makeBase(line), kind: "blank" });
      continue;
    }

    const firstNonWhitespace = text.search(/\S/u);
    const marker = text[firstNonWhitespace];
    if (marker === "#" || marker === ";") {
      nodes.push({
        ...makeBase(line),
        kind: "comment",
        marker,
        text: text.slice(firstNonWhitespace + 1),
      });
      continue;
    }

    if (trimmed.startsWith("[")) {
      const sectionMatch = /^(\s*)\[([^\]\r\n]+)\](\s*)$/u.exec(text);
      if (sectionMatch === null) {
        issues.push({
          code: "RWPARSE002",
          severity: "error",
          message: "节标题缺少右方括号或包含尾随内容",
          line: line.line,
          range: span(line.startByte, line.contentEndByte),
        });
        nodes.push({ ...makeBase(line), kind: "raw", text });
        continue;
      }
      const sectionName = sectionMatch[2]?.trim() ?? "";
      const openBracketCharacter = (sectionMatch[1]?.length ?? 0) + 1;
      const rawName = sectionMatch[2] ?? "";
      const leadingNameWhitespace = rawName.search(/\S/u);
      const trailingNameWhitespace = rawName.match(/\s*$/u)?.[0].length ?? 0;
      const nameStartCharacter = openBracketCharacter + Math.max(0, leadingNameWhitespace);
      const nameEndCharacter = openBracketCharacter + rawName.length - trailingNameWhitespace;
      currentSection = sectionName;
      nodes.push({
        ...makeBase(line),
        kind: "section",
        name: sectionName,
        nameRange: span(
          line.startByte + byteOffset(text, nameStartCharacter),
          line.startByte + byteOffset(text, nameEndCharacter),
        ),
      });
      continue;
    }

    if (currentSection?.toLocaleLowerCase("en").startsWith("comment_") === true) {
      nodes.push({ ...makeBase(line), kind: "raw", text });
      continue;
    }

    if (trimmed.startsWith('"""')) {
      nodes.push({ ...makeBase(line), kind: "raw", text });
      inDisabledBlock = tripleQuoteCount(text) % 2 === 1;
      continue;
    }

    const property = parseProperty(text, line, currentSection);
    if (property !== undefined) {
      if (tripleQuoteCount(property.rawValue) % 2 === 1) {
        let endIndex = lineIndex + 1;
        let quoteCount = tripleQuoteCount(property.rawValue);
        for (; endIndex < lines.length; endIndex += 1) {
          const endLine = lines[endIndex] as PhysicalLine;
          try {
            quoteCount += tripleQuoteCount(
              fatalDecoder.decode(source.subarray(endLine.startByte, endLine.contentEndByte)),
            );
          } catch {
            break;
          }
          if (quoteCount % 2 === 0) {
            const multilineLine: PhysicalLine = {
              ...line,
              contentEndByte: endLine.contentEndByte,
              endByte: endLine.endByte,
              lineEnding: endLine.lineEnding,
            };
            const multilineText = fatalDecoder.decode(
              source.subarray(line.startByte, endLine.contentEndByte),
            );
            nodes.push(parseProperty(multilineText, multilineLine, currentSection) as PropertyNode);
            lineIndex = endIndex;
            break;
          }
        }
        if (lineIndex === endIndex) {
          continue;
        }
      }
      nodes.push(property);
      continue;
    }

    issues.push({
      code: "RWPARSE003",
      severity: "error",
      message: "属性行缺少冒号或等号分隔符",
      line: line.line,
      range: span(line.startByte, line.contentEndByte),
    });
    nodes.push({ ...makeBase(line), kind: "raw", text });
  }

  return {
    source,
    hasBom,
    predominantLineEnding: lineEndingPreference(lines),
    nodes,
    issues,
  };
}
