import { describe, expect, it } from "bun:test";
import { utils, write } from "xlsx";
import { SHEET_LIMITS, Workbook } from "./workbook";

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
    for (const [format, zipped] of [
      ["xlsx", true],
      ["ods", true],
      ["xls", false],
    ] as const) {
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
        zipped,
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

  it("cuts long and wide sheets and says so", () => {
    const rows = Array.from({ length: SHEET_LIMITS.rows + 5 }, (_, index) => [
      index,
    ]);
    const wide = [Array.from({ length: SHEET_LIMITS.columns + 1 }, () => "x")];
    const result = Workbook.read(
      book({ Long: rows, Wide: wide }, "xlsx"),
      true,
    );
    if (result.type !== "ready") throw new Error(result.type);
    const [long, broad] = result.sheets;
    expect(long?.rows.length).toBe(SHEET_LIMITS.rows);
    expect(long?.moreRows).toBe(true);
    expect(broad?.rows[0]?.length).toBe(SHEET_LIMITS.columns);
    expect(broad?.moreColumns).toBe(true);
  });

  it("calls anything that is not a workbook damaged", () => {
    expect(
      Workbook.read(new TextEncoder().encode("PK not really"), true),
    ).toEqual({
      type: "damaged",
    });
  });
});
