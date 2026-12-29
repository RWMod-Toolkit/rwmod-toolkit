import { kernel } from "./parser.js";
import type {
  PropertyNode,
  PropertySelector,
  RwmodDocument,
  SectionNode,
  TextEdit,
} from "./types.js";

const encoder = new TextEncoder();

export function applyTextEdits(source: Uint8Array, edits: readonly TextEdit[]): Uint8Array {
  const replacements = edits.map(({ range, newText }) => {
    if (!Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByte) ||
        range.startByte < 0 || range.endByte < range.startByte || range.endByte > source.length) {
      throw new RangeError("文本编辑范围越界或彼此重叠");
    }
    return { ...range, content: typeof newText === "string" ? encoder.encode(newText) : newText };
  });
  try { return kernel.applyEdits(source, replacements); }
  catch (cause) { throw new RangeError("文本编辑范围越界或彼此重叠", { cause }); }
}

function equal(left: string, right: string, caseSensitive: boolean): boolean {
  return caseSensitive ? left === right :
    left.normalize("NFC").toLocaleLowerCase("en") === right.normalize("NFC").toLocaleLowerCase("en");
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

function sectionInsertionByte(document: RwmodDocument, sectionNode: SectionNode): number {
  const sectionIndex = document.nodes.indexOf(sectionNode);
  const nextSection = document.nodes
    .slice(sectionIndex + 1)
    .find((node): node is SectionNode => node.kind === "section");
  return nextSection?.range.startByte ?? document.source.length;
}

export function selectOccurrence<T extends SectionNode | PropertyNode>(
  nodes: readonly T[],
  label: string,
  occurrence?: number,
): T {
  const target = nodes[(occurrence ?? 1) - 1];
  if (!target || (occurrence === undefined && nodes.length > 1)) {
    const candidates = nodes.map((node, i) => String(i + 1) + "→行" + node.line).join("、");
    throw new Error(label + (target ? " 出现多次，请指定序号" : " 未找到第 " + (occurrence ?? 1) + " 项") +
      "，候选 " + (candidates || "无"));
  }
  return target;
}

export function createSectionEdit(
  document: RwmodDocument,
  input: {
    section: string;
    before?: string | undefined;
    sectionOccurrence?: number | undefined;
    properties?: readonly { key: string; value: string }[] | undefined;
  },
): TextEdit | undefined {
  const { section, before, sectionOccurrence, properties } = input;
  if (!before && sectionOccurrence) throw new Error("节锚点序号需要 before");
  const sections = document.nodes.filter((node): node is SectionNode => node.kind === "section");
  const named = (name: string) => sections.filter(node => equal(node.name, name, false));
  const anchors = before ? named(before) : [];
  if (before && !anchors.length) {
    const candidates = sections.slice(0, 8).map(node => "[" + node.name + "] 行" + node.line);
    throw new Error("节锚点 [" + before + "] 未找到，候选 " + (candidates.join("、") || "无"));
  }
  const anchor = before ? selectOccurrence(anchors, "节锚点 [" + before + "]", sectionOccurrence) : undefined;
  const existing = named(section);
  if (existing.length) {
    const header = selectOccurrence(existing, "目标节 [" + section + "]");
    const end = sectionInsertionByte(document, header);
    const body = document.nodes.filter(node => node.range.startByte > header.range.startByte &&
      node.range.startByte < end && node.kind !== "blank" && node.kind !== "comment");
    if (properties && header.name === section && (!anchor || header.line < anchor.line) &&
      body.length === properties.length && body.every((node, i) => node.kind === "property" &&
        node.key === properties[i]!.key && node.rawValue.trim() === properties[i]!.value.trim())) return undefined;
    throw new Error("节已存在：[" + section + "] 行" + header.line + "，内容或位置冲突");
  }
  let position = anchor ? document.nodes.indexOf(anchor) : document.nodes.length;
  // 与锚点相邻的说明留在原节标题前。
  if (anchor) while (document.nodes[position - 1]?.kind === "comment") position--;
  const offset = document.nodes[position]?.range.startByte ?? document.source.length;
  const previous = document.nodes[position - 1];
  const eol = document.predominantLineEnding;
  const prefix = previous && previous.range.startByte < previous.range.endByte ?
    (previous.lineEnding ? "" : eol) + (previous.kind === "blank" ? "" : eol) : "";
  const lines = ["[" + section + "]", ...(properties ?? []).map(({ key, value }) => key + ":" + value)];
  return {
    range: { startByte: offset, endByte: offset },
    newText: prefix + lines.join(eol) + eol + (anchor ? eol : ""),
  };
}

export function setPropertyEdit(document: RwmodDocument, selector: PropertySelector, value: string): TextEdit {
  return JSON.parse(kernel.configEdits(document.source, "set", JSON.stringify(selector), value))[0];
}

export function removePropertyEdit(document: RwmodDocument, selector: PropertySelector): TextEdit {
  return JSON.parse(kernel.configEdits(document.source, "remove", JSON.stringify(selector)))[0];
}

export function removeEmptySectionEdit(document: RwmodDocument, section: string): TextEdit {
  return JSON.parse(kernel.configEdits(document.source, "empty", JSON.stringify({ section })))[0];
}

export function removeSectionEdits(document: RwmodDocument, section: string, sectionOccurrence: number | undefined,
  comments: "keep" | "remove"): readonly TextEdit[] {
  return JSON.parse(kernel.configEdits(document.source, "section", JSON.stringify({ section, sectionOccurrence }), comments));
}

export function renderDocument(document: RwmodDocument, edits: readonly TextEdit[] = []): Uint8Array {
  return edits.length === 0 ? document.source : applyTextEdits(document.source, edits);
}
