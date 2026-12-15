export interface XlsCellRecord {
  readonly column: number;
  readonly value: string;
  readonly formula?: string;
  readonly hyperlink?: string;
}

export interface XlsRowRecord {
  readonly row: number;
  readonly cells: readonly XlsCellRecord[];
}

export interface XlsSheetRecord {
  readonly name: string;
  readonly rows: readonly XlsRowRecord[];
}

export interface XlsWorkerRejection {
  readonly locator: string;
  readonly reason: "formula" | "macro" | "externalLink" | "oversized" | "adapterError";
  readonly excerpt: string;
}

export interface XlsWorkerResponse {
  readonly sheets: readonly XlsSheetRecord[];
  readonly rejections: readonly XlsWorkerRejection[];
}

export interface XlsWorkerRequest {
  readonly path: string;
  readonly maxCells: number;
  readonly maxRows: number;
}
