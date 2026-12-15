export interface ByteSpan {
  readonly startByte: number;
  readonly endByte: number;
}

export type LineEnding = "\r\n" | "\n" | "\r" | "";

interface BaseNode {
  readonly range: ByteSpan;
  readonly contentRange: ByteSpan;
  readonly line: number;
  readonly lineEnding: LineEnding;
}

export interface BlankNode extends BaseNode {
  readonly kind: "blank";
}

export interface CommentNode extends BaseNode {
  readonly kind: "comment";
  readonly marker: "#" | ";";
  readonly text: string;
}

export interface SectionNode extends BaseNode {
  readonly kind: "section";
  readonly name: string;
  readonly nameRange: ByteSpan;
}

export interface PropertyNode extends BaseNode {
  readonly kind: "property";
  readonly section: string | undefined;
  readonly key: string;
  readonly keyRange: ByteSpan;
  readonly separator: ":" | "=";
  readonly separatorRange: ByteSpan;
  readonly rawValue: string;
  readonly value: string;
  readonly rawValueRange: ByteSpan;
  readonly valueRange: ByteSpan;
}

export interface RawNode extends BaseNode {
  readonly kind: "raw";
  readonly text: string;
}

export type CstNode = BlankNode | CommentNode | SectionNode | PropertyNode | RawNode;

export interface ParseIssue {
  readonly code: "RWPARSE001" | "RWPARSE002" | "RWPARSE003";
  readonly severity: "error";
  readonly message: string;
  readonly line: number;
  readonly range: ByteSpan;
}

export interface RwmodDocument {
  readonly source: Uint8Array;
  readonly hasBom: boolean;
  readonly predominantLineEnding: Exclude<LineEnding, "">;
  readonly nodes: readonly CstNode[];
  readonly issues: readonly ParseIssue[];
}

export interface TextEdit {
  readonly range: ByteSpan;
  readonly newText: string | Uint8Array;
}

export interface PropertySelector {
  readonly section: string;
  readonly key: string;
  readonly occurrence?: number;
  readonly sectionOccurrence?: number;
  readonly caseSensitive?: boolean;
}
