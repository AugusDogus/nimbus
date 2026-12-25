import { describe, expect, it } from "bun:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { utils, write } from "xlsx";
import { OFFICE_LIMITS } from "@nimbus/documents/office-package";
import { SHEET_LIMITS, Workbook } from "./workbook";

/**
 * An xlsx of `sheets` sheets of `rows` rows, each row a cell in A and one in XFD, the last
 * column, and each sheet's dimension claiming the whole grid.
 */
function wideBook(sheets: number, rows: number) {
  const each = (make: (index: number) => string) =>
    Array.from({ length: sheets }, (_, index) => make(index + 1)).join("");
  const cells = Array.from(
    { length: rows },
    (_, index) =>
      `<row r="${index + 1}"><c r="A${index + 1}" t="inlineStr"><is><t>a</t></is></c><c r="XFD${index + 1}" t="inlineStr"><is><t>z</t></is></c></row>`,
  ).join("");
  const sheet = strToU8(
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:XFD1048576"/><sheetData>${cells}</sheetData></worksheet>`,
  );
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${each((index) => `<Override PartName="/xl/worksheets/sheet${index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)}</Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${each((index) => `<sheet name="Sheet ${index}" sheetId="${index}" r:id="rId${index}"/>`)}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${each((index) => `<Relationship Id="rId${index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index}.xml"/>`)}</Relationships>`,
    ),
  };
  for (let index = 1; index <= sheets; index++)
    files[`xl/worksheets/sheet${index}.xml`] = sheet;
  return zipSync(files);
}

function book(
  sheets: Record<string, unknown[][]>,
  bookType: "xlsx" | "ods" | "xls",
) {
  const workbook = utils.book_new();
  for (const [name, rows] of Object.entries(sheets))
    utils.book_append_sheet(workbook, utils.aoa_to_sheet(rows), name);
  const bytes: unknown = write(workbook, { type: "array", bookType });
  if (!(bytes instanceof ArrayBuffer)) throw new Error("expected bytes");
  return new Uint8Array(bytes);
}

describe("Workbook.read", () => {
  it("reads every sheet's cells as the text they show", () => {
    for (const format of ["xlsx", "ods", "xls"] as const) {
      const result = Workbook.read(
        book(
          {
            Budget: [
              ["Team", "Actual"],
              ["Design", 10400],
            ],
            Notes: [["Checked"]],
          },
          format,
        ),
      );
      if (result.type !== "ready") throw new Error(`${format}: ${result.type}`);
      expect(result.sheets.map((sheet) => sheet.name)).toEqual([
        "Budget",
        "Notes",
      ]);
      expect(result.sheets[0]?.rows).toEqual([
        ["Team", "Actual"],
        ["Design", "10400"],
      ]);
      expect(result.sheets[0]?.moreRows).toBe(false);
    }
  });

  it("keeps cells at their own row and column when a sheet does not start at A1", () => {
    for (const bookType of ["xlsx", "ods", "xls"] as const) {
      const workbook = utils.book_new();
      const sheet = utils.sheet_add_aoa(
        utils.aoa_to_sheet([]),
        [
          ["Item", "Cost"],
          ["Tea", 3],
        ],
        { origin: "C5" },
      );
      sheet["!ref"] = "C5:D6";
      utils.book_append_sheet(workbook, sheet, "Costs");
      const bytes: unknown = write(workbook, { type: "array", bookType });
      if (!(bytes instanceof ArrayBuffer)) throw new Error("expected bytes");
      const result = Workbook.read(new Uint8Array(bytes));
      if (result.type !== "ready")
        throw new Error(`${bookType}: ${result.type}`);
      const rows = result.sheets[0]?.rows ?? [];
      expect(rows.slice(0, 4).flat().join("")).toBe("");
      expect(rows.slice(4)).toEqual([
        ["", "", "Item", "Cost"],
        ["", "", "Tea", "3"],
      ]);
    }
  });

  it("cuts long and wide sheets and says so", () => {
    const rows = Array.from({ length: SHEET_LIMITS.rows + 5 }, (_, index) => [
      index,
    ]);
    const wide = [Array.from({ length: SHEET_LIMITS.columns + 1 }, () => "x")];
    const result = Workbook.read(book({ Long: rows, Wide: wide }, "xlsx"));
    if (result.type !== "ready") throw new Error(result.type);
    const [long, broad] = result.sheets;
    expect(long?.rows.length).toBe(SHEET_LIMITS.rows);
    expect(long?.moreRows).toBe(true);
    expect(broad?.rows[0]?.length).toBe(SHEET_LIMITS.columns);
    expect(broad?.moreColumns).toBe(true);
  });

  it("calls anything that is not a workbook damaged", () => {
    expect(
      Workbook.read(new TextEncoder().encode("PK\x03\x04 not really")),
    ).toEqual({
      type: "damaged",
    });
  });

  it("lays out only the cells shown when a sheet's range claims the whole grid", () => {
    const started = performance.now();
    const result = Workbook.read(wideBook(1, SHEET_LIMITS.rows));
    expect(performance.now() - started).toBeLessThan(150);
    if (result.type !== "ready") throw new Error(result.type);
    const [sheet] = result.sheets;
    const rowLimit = SHEET_LIMITS.cells / SHEET_LIMITS.columns;
    expect(sheet?.rows).toHaveLength(rowLimit);
    expect(
      sheet?.rows.every((row) => row.length === SHEET_LIMITS.columns),
    ).toBe(true);
    expect(sheet?.moreRows).toBe(true);
    expect(sheet?.moreColumns).toBe(true);
  });

  it("parses only the sheets shown", () => {
    const result = Workbook.read(wideBook(SHEET_LIMITS.sheets + 30, 2));
    if (result.type !== "ready") throw new Error(result.type);
    expect(result.sheets).toHaveLength(SHEET_LIMITS.sheets);
    expect(result.moreSheets).toBe(true);
  });

  it("unpacks a ZIP within the package limits whatever kind of workbook it is named", () => {
    const files = unzipSync(book({ Budget: [["Team"]] }, "xlsx"));
    for (let index = 0; index < OFFICE_LIMITS.entries; index++)
      files[`extra/${index}.xml`] = new Uint8Array(0);
    expect(Workbook.read(zipSync(files))).toEqual({ type: "too-large" });
  });
});
