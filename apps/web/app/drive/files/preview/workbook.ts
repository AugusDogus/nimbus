import { zipSync } from "fflate";
import { read as readWorkbook, utils } from "xlsx";
import { OfficePackage } from "@nimbus/documents/office-package";

/** A spreadsheet's sheets as the text their cells show, cut to what a preview can draw. */
export type Sheet = {
  name: string;
  rows: string[][];
  moreRows: boolean;
  moreColumns: boolean;
};

export type Workbook =
  | { type: "ready"; sheets: Sheet[]; moreSheets: boolean }
  | { type: "too-large" }
  | { type: "damaged" };

export const SHEET_LIMITS = {
  rows: 1000,
  columns: 100,
  /** Rows shown shrink for wide sheets, so one sheet never renders more cells than this. */
  cells: 20_000,
  sheets: 50,
} as const;

/** Whether `bytes` start as a ZIP archive does, whatever the file's name says it is. */
const isZip = (bytes: Uint8Array) =>
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06));

/**
 * Reads `bytes`. A ZIP package (xlsx, xlsm, ods, or any file whose bytes are one) is unpacked
 * within OfficePackage's limits first and handed on stored, so SheetJS inflates nothing it was
 * not allowed to; an older binary workbook (xls) is bounded by the file size limit. Only the
 * first sheets, and their first rows and columns, are parsed and laid out.
 */
function read(bytes: Uint8Array): Workbook {
  let input = bytes;
  if (isZip(bytes)) {
    const unpacked = OfficePackage.read(bytes);
    if (unpacked.type !== "ready") return unpacked;
    input = zipSync(unpacked.files, { level: 0 });
  }
  try {
    const book = readWorkbook(input, {
      type: "array",
      dense: true,
      sheetRows: SHEET_LIMITS.rows,
      cellFormula: false,
      cellHTML: false,
      bookVBA: false,
      sheets: Array.from({ length: SHEET_LIMITS.sheets }, (_, index) => index),
    });
    const sheets = book.SheetNames.slice(0, SHEET_LIMITS.sheets).map(
      (name): Sheet => {
        const sheet = book.Sheets[name];
        // SheetJS types a sheet's keys loosely; the ranges are strings when present.
        const full: unknown = sheet?.["!fullref"] ?? sheet?.["!ref"];
        const read: unknown = sheet?.["!ref"];
        if (
          sheet === undefined ||
          typeof full !== "string" ||
          typeof read !== "string"
        )
          return { name, rows: [], moreRows: false, moreColumns: false };
        const range = utils.decode_range(full);
        const width = Math.min(range.e.c + 1, SHEET_LIMITS.columns);
        const rowLimit = Math.min(
          SHEET_LIMITS.rows,
          Math.floor(SHEET_LIMITS.cells / Math.max(1, width)),
        );
        // Only the cells shown are laid out: a sheet whose range claims the whole grid costs
        // no more than one that fills what the preview draws. They start at A1, as the
        // preview's row and column labels do, wherever the sheet's own range starts.
        const cells = utils.decode_range(read);
        const shown = {
          s: { r: 0, c: 0 },
          e: {
            r: Math.min(cells.e.r, rowLimit - 1),
            c: Math.min(cells.e.c, SHEET_LIMITS.columns - 1),
          },
        };
        const rows = utils
          .sheet_to_json<unknown[]>(sheet, {
            header: 1,
            raw: false,
            defval: "",
            blankrows: true,
            range: shown,
          })
          .map((row) => row.map((cell) => String(cell)));
        return {
          name,
          rows,
          moreRows: range.e.r + 1 > rowLimit,
          moreColumns: range.e.c + 1 > SHEET_LIMITS.columns,
        };
      },
    );
    return {
      type: "ready",
      sheets,
      moreSheets: book.SheetNames.length > SHEET_LIMITS.sheets,
    };
  } catch {
    return { type: "damaged" };
  }
}

export const Workbook = { read } as const;
