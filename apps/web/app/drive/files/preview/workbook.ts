import { zipSync } from "fflate";
import { read as readWorkbook, utils } from "xlsx";
import { OfficePackage } from "./office-package";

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

/**
 * Reads `bytes`. A ZIP package (xlsx, xlsm, ods) is unpacked within OfficePackage's limits first
 * and handed on stored, so SheetJS inflates nothing it was not allowed to; an older binary
 * workbook (xls) is bounded by the file size limit. Only the first rows are parsed.
 */
function read(bytes: Uint8Array, zipped: boolean): Workbook {
  let input = bytes;
  if (zipped) {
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
    });
    const sheets = book.SheetNames.slice(0, SHEET_LIMITS.sheets).map(
      (name): Sheet => {
        const sheet = book.Sheets[name];
        // SheetJS types a sheet's keys loosely; the ranges are strings when present.
        const full: unknown = sheet?.["!fullref"] ?? sheet?.["!ref"];
        if (sheet === undefined || typeof full !== "string")
          return { name, rows: [], moreRows: false, moreColumns: false };
        const range = utils.decode_range(full);
        const width = Math.min(range.e.c + 1, SHEET_LIMITS.columns);
        const rowLimit = Math.min(
          SHEET_LIMITS.rows,
          Math.floor(SHEET_LIMITS.cells / Math.max(1, width)),
        );
        const rows = utils
          .sheet_to_json<unknown[]>(sheet, {
            header: 1,
            raw: false,
            defval: "",
            blankrows: true,
          })
          .slice(0, rowLimit)
          .map((row) =>
            row.slice(0, SHEET_LIMITS.columns).map((cell) => String(cell)),
          );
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
