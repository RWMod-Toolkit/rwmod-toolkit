import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import XLSX from "xlsx";
import type {
  XlsCellRecord,
  XlsRowRecord,
  XlsSheetRecord,
  XlsWorkerRejection,
  XlsWorkerRequest,
  XlsWorkerResponse,
} from "./xls-protocol.js";

function requestFromWorkerData(value: unknown): XlsWorkerRequest {
  if (typeof value !== "object" || value === null) throw new Error("Worker 请求必须是对象");
  const candidate = value as Readonly<Record<string, unknown>>;
  if (
    typeof candidate["path"] !== "string" ||
    typeof candidate["maxCells"] !== "number" ||
    typeof candidate["maxRows"] !== "number"
  ) {
    throw new Error("Worker 请求字段无效");
  }
  return {
    path: candidate["path"],
    maxCells: candidate["maxCells"],
    maxRows: candidate["maxRows"],
  };
}

function cellValue(cell: XLSX.CellObject): string {
  if (cell.w !== undefined) return cell.w;
  if (cell.v === undefined || cell.v === null) return "";
  if (cell.v instanceof Date) return cell.v.toISOString();
  return String(cell.v);
}

function hyperlinkTarget(cell: XLSX.CellObject): string | undefined {
  const link = cell.l as Readonly<Record<string, unknown>> | undefined;
  const target = link?.["Target"];
  return typeof target === "string" ? target : undefined;
}

function readWorkbook(request: XlsWorkerRequest): XlsWorkerResponse {
  const workbook = XLSX.read(readFileSync(request.path), {
    cellDates: false,
    cellFormula: true,
    cellHTML: false,
    cellNF: false,
    cellStyles: false,
    bookDeps: false,
    bookFiles: false,
    bookVBA: true,
    dense: false,
    WTF: false,
  });
  const sheets: XlsSheetRecord[] = [];
  const rejections: XlsWorkerRejection[] = [];
  let totalCells = 0;
  let totalRows = 0;

  const workbookWithVba = workbook as XLSX.WorkBook & { readonly vbaraw?: unknown };
  if (workbookWithVba.vbaraw !== undefined) {
    rejections.push({
      locator: "workbook:vba",
      reason: "macro",
      excerpt: "工作簿包含 VBA 数据；内容未执行也未导出",
    });
  }

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (sheet === undefined) continue;
    const reference = sheet["!ref"];
    if (reference === undefined) {
      sheets.push({ name: sheetName, rows: [] });
      continue;
    }
    const range = XLSX.utils.decode_range(reference);
    const rows: XlsRowRecord[] = [];
    for (let rowIndex = range.s.r; rowIndex <= range.e.r; rowIndex += 1) {
      totalRows += 1;
      if (totalRows > request.maxRows) {
        rejections.push({
          locator: `${sheetName}!${rowIndex + 1}`,
          reason: "oversized",
          excerpt: `工作簿超过 ${request.maxRows} 行限制`,
        });
        return { sheets, rejections };
      }
      const cells: XlsCellRecord[] = [];
      for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
        const address = XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex });
        const cell = sheet[address];
        if (cell === undefined) continue;
        totalCells += 1;
        if (totalCells > request.maxCells) {
          rejections.push({
            locator: `${sheetName}!${address}`,
            reason: "oversized",
            excerpt: `工作簿超过 ${request.maxCells} 个非空单元格限制`,
          });
          return { sheets, rejections };
        }
        const formula = typeof cell.f === "string" ? cell.f : undefined;
        const hyperlink = hyperlinkTarget(cell);
        cells.push({
          column: columnIndex + 1,
          value: cellValue(cell),
          ...(formula === undefined ? {} : { formula }),
          ...(hyperlink === undefined ? {} : { hyperlink }),
        });
      }
      rows.push({ row: rowIndex + 1, cells });
    }
    sheets.push({ name: sheetName, rows });
  }
  return { sheets, rejections };
}

try {
  const response = readWorkbook(requestFromWorkerData(workerData));
  parentPort?.postMessage(response);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const response: XlsWorkerResponse = {
    sheets: [],
    rejections: [{ locator: "workbook", reason: "adapterError", excerpt: message.slice(0, 2_048) }],
  };
  parentPort?.postMessage(response);
}
