import { zipSync } from "fflate";
import { read as readWorkbook, utils } from "xlsx";
import { TEXT_LIMIT, type DocumentText } from "./document-text";
import { OfficePackage } from "./office-package";

/** Spreadsheet formats SheetJS reads. */
export type SheetFormat = "xlsx" | "xlsm" | "xls" | "ods";

/** Whether `bytes` start as a ZIP archive does. */
const isZip = (bytes: Uint8Array) =>
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06));

/** An encrypted xlsx, xlsm or ods is a compound file rather than a ZIP. */
const isCompoundFile = (bytes: Uint8Array) =>
  bytes[0] === 0xd0 &&
  bytes[1] === 0xcf &&
  bytes[2] === 0x11 &&
  bytes[3] === 0xe0;

function parse(input: Uint8Array) {
  try {
    return {
      type: "ready" as const,
      book: readWorkbook(input, {
        type: "array",
        dense: true,
        cellFormula: false,
        cellHTML: false,
        cellStyles: false,
        bookVBA: false,
      }),
    };
  } catch (error) {
    // SheetJS names a password-protected workbook in its message.
    return error instanceof Error && /password|encrypt/i.test(error.message)
      ? { type: "encrypted" as const }
      : { type: "damaged" as const };
  }
}

/**
 * A workbook's cells as text: each sheet's name, then its rows, cells separated by spaces. A
 * ZIP package is unpacked within OfficePackage's limits first and handed on stored, as previews
 * do, so SheetJS inflates nothing it was not allowed to. SheetJS holds the whole workbook in
 * memory, 13 to 30 times the file's size, so callers cap the file size and run this in a
 * bounded process.
 */
function read(
  bytes: Uint8Array,
  format: SheetFormat,
  limit = TEXT_LIMIT,
): DocumentText {
  let input = bytes;
  if (isZip(bytes)) {
    const unpacked = OfficePackage.read(bytes);
    if (unpacked.type !== "ready") return unpacked;
    input = zipSync(unpacked.files, { level: 0 });
  } else if (format !== "xls" && isCompoundFile(bytes))
    return { type: "encrypted" };
  const book = parse(input);
  if (book.type !== "ready") return book;
  const parts: string[] = [];
  let length = 0;
  for (const name of book.book.SheetNames) {
    const sheet = book.book.Sheets[name];
    if (sheet === undefined) continue;
    const rows = utils
      .sheet_to_csv(sheet, { FS: "\t", blankrows: false, strip: true })
      .split("\n")
      .map((row) => row.replace(/\s+/g, " ").trim())
      .filter((row) => row !== "");
    for (const line of [name, ...rows]) {
      if (length + line.length + 1 > limit) {
        const room = limit - length - 1;
        if (room > 0) parts.push(line.slice(0, room));
        return { type: "text", text: parts.join("\n"), partial: true };
      }
      parts.push(line);
      length += line.length + 1;
    }
  }
  return { type: "text", text: parts.join("\n"), partial: false };
}

export const SheetText = { read } as const;
