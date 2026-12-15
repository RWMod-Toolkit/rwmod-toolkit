import type {
  PropertyNode,
  PropertySelector,
  RwmodDocument,
  SectionNode,
  TextEdit,
} from "./types.js";

const encoder = new TextEncoder();

function encoded(edit: TextEdit): Uint8Array {
  return typeof edit.newText === "string" ? encoder.encode(edit.newText) : edit.newText;
}

export function applyTextEdits(source: Uint8Array, edits: readonly TextEdit[]): Uint8Array {
  const ordered = [...edits].sort((left, right) => left.range.startByte - right.range.startByte);
  let previousEnd = 0;
  let outputLength = source.length;

  for (const edit of ordered) {
    if (
      edit.range.startByte < previousEnd ||
      edit.range.startByte < 0 ||
      edit.range.endByte < edit.range.startByte ||
      edit.range.endByte > source.length
    ) {
      throw new RangeError("文本编辑范围越界或彼此重叠");
    }
    previousEnd = edit.range.endByte;
    outputLength += encoded(edit).length - (edit.range.endByte - edit.range.startByte);
  }

  const output = new Uint8Array(outputLength);
  let sourceOffset = 0;
  let outputOffset = 0;
  for (const edit of ordered) {
    const replacement = encoded(edit);
    const untouched = source.subarray(sourceOffset, edit.range.startByte);
    output.set(untouched, outputOffset);
    outputOffset += untouched.length;
    output.set(replacement, outputOffset);
    outputOffset += replacement.length;
    sourceOffset = edit.range.endByte;
  }
  output.set(source.subarray(sourceOffset), outputOffset);
  return output;
}

function equal(left: string, right: string, caseSensitive: boolean): boolean {
  return caseSensitive ? left === right : left.toLocaleLowerCase("en") === right.toLocaleLowerCase("en");
}

export function findProperties(
  document: RwmodDocument,
  selector: PropertySelector,
): readonly PropertyNode[] {
  const caseSensitive = selector.caseSensitive ?? false;
  let sectionOccurrence = 0;
  let inSection = false;
  return document.nodes.filter((node): node is PropertyNode => {
    if (node.kind === "section") {
      inSection = equal(node.name, selector.section, caseSensitive);
      if (inSection) sectionOccurrence++;
    }
    return node.kind === "property" && inSection &&
      (selector.sectionOccurrence === undefined || selector.sectionOccurrence === sectionOccurrence) &&
      equal(node.key, selector.key, caseSensitive);
  });
}

function findSection(document: RwmodDocument, selector: PropertySelector): SectionNode | undefined {
  return document.nodes.filter((node): node is SectionNode => node.kind === "section" &&
    equal(node.name, selector.section, selector.caseSensitive ?? false))[(selector.sectionOccurrence ?? 1) - 1];
}

function sectionInsertionByte(document: RwmodDocument, sectionNode: SectionNode): number {
  const sectionIndex = document.nodes.indexOf(sectionNode);
  const nextSection = document.nodes
    .slice(sectionIndex + 1)
    .find((node): node is SectionNode => node.kind === "section");
  return nextSection?.range.startByte ?? document.source.length;
}

function propertyStyle(document: RwmodDocument, section: SectionNode): ":" | "=" {
  const end = sectionInsertionByte(document, section);
  const property = document.nodes.find((node): node is PropertyNode => node.kind === "property" &&
    node.range.startByte > section.range.startByte && node.range.startByte < end);
  return property?.separator ?? ":";
}

export function setPropertyEdit(
  document: RwmodDocument,
  selector: PropertySelector,
  value: string,
): TextEdit {
  if (/[\r\n]/u.test(value) && !/^"""[\s\S]*"""$/u.test(value)) throw new Error("多行值必须使用原版三引号语法");
  const occurrence = selector.occurrence ?? 1;
  const existing = findProperties(document, selector)[occurrence - 1];
  if (existing !== undefined) {
    return { range: existing.valueRange, newText: value };
  }

  if (occurrence > 1) throw new Error(`未找到属性 [${selector.section}] ${selector.key} 的第 ${occurrence} 次出现`);
  const sectionNode = findSection(document, selector);
  if (sectionNode === undefined && selector.sectionOccurrence !== undefined) throw new Error(`未找到节 [${selector.section}] 的第 ${selector.sectionOccurrence} 次出现`);
  if (sectionNode === undefined) {
    const eol = document.predominantLineEnding;
    const needsLeadingEol =
      document.source.length > 0 &&
      !document.source.subarray(Math.max(0, document.source.length - 2)).some((byte) => byte === 0x0a || byte === 0x0d);
    const prefix = needsLeadingEol ? eol : "";
    return {
      range: { startByte: document.source.length, endByte: document.source.length },
      newText: `${prefix}[${selector.section}]${eol}${selector.key}:${value}${eol}`,
    };
  }

  const insertionByte = sectionInsertionByte(document, sectionNode);
  const separator = propertyStyle(document, sectionNode);
  const previousNode = document.nodes.findLast((node) => node.range.endByte <= insertionByte);
  const needsLeadingEol = previousNode?.lineEnding === "";
  return {
    range: { startByte: insertionByte, endByte: insertionByte },
    newText: `${needsLeadingEol ? document.predominantLineEnding : ""}${selector.key}${separator}${value}${document.predominantLineEnding}`,
  };
}

export function removePropertyEdit(
  document: RwmodDocument,
  selector: PropertySelector,
): TextEdit {
  const occurrence = selector.occurrence ?? 1;
  const existing = findProperties(document, selector)[occurrence - 1];
  if (existing === undefined) {
    throw new Error(`未找到属性 [${selector.section}] ${selector.key} 的第 ${occurrence} 次出现`);
  }
  return { range: existing.range, newText: "" };
}

export function removeEmptySectionEdit(document: RwmodDocument, sectionName: string): TextEdit {
  const sections = document.nodes.filter(
    (node): node is SectionNode => node.kind === "section" && equal(node.name, sectionName, false),
  );
  if (sections.length === 0) throw new Error(`未找到节 [${sectionName}]`);
  if (sections.length > 1) throw new Error(`节 [${sectionName}] 出现多次，拒绝按名称清理`);
  const section = sections[0]!;
  const sectionIndex = document.nodes.indexOf(section);
  const nextSection = document.nodes
    .slice(sectionIndex + 1)
    .find((node): node is SectionNode => node.kind === "section");
  const body = document.nodes.slice(
    sectionIndex + 1,
    nextSection === undefined ? document.nodes.length : document.nodes.indexOf(nextSection),
  );
  if (body.some((node) => node.kind !== "blank")) throw new Error(`节 [${sectionName}] 不是空节，拒绝删除`);
  return {
    range: { startByte: section.range.startByte, endByte: nextSection?.range.startByte ?? document.source.length },
    newText: "",
  };
}

export function removeSectionEdits(
  document: RwmodDocument,
  sectionName: string,
  sectionOccurrence: number | undefined,
  comments: "keep" | "remove",
): readonly TextEdit[] {
  const sections = document.nodes.filter(
    (node): node is SectionNode => node.kind === "section" && equal(node.name, sectionName, false),
  );
  if (sectionOccurrence === undefined && sections.length > 1) throw new Error(`节 [${sectionName}] 出现多次，请指定节序号`);
  const section = sections[(sectionOccurrence ?? 1) - 1];
  if (section === undefined) throw new Error(`未找到节 [${sectionName}] 的第 ${sectionOccurrence ?? 1} 次出现`);
  const start = document.nodes.indexOf(section);
  const next = document.nodes.findIndex((node, index) => index > start && node.kind === "section");
  const nodes = document.nodes.slice(start, next === -1 ? undefined : next);
  if (comments === "remove") return [{ range: { startByte: section.range.startByte, endByte: nodes.at(-1)!.range.endByte }, newText: "" }];
  return nodes.filter((node) => node.kind !== "comment" && node.kind !== "blank")
    .map((node) => ({ range: node.range, newText: "" }));
}

export function renderDocument(document: RwmodDocument, edits: readonly TextEdit[] = []): Uint8Array {
  return edits.length === 0 ? document.source : applyTextEdits(document.source, edits);
}
