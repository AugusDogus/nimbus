import { describe, expect, it } from "bun:test";
import { DatabaseContents } from "./database-contents";

describe("DatabaseContents", () => {
  it("accepts listings and rows as the reader prints them", () => {
    const listing = {
      type: "tables" as const,
      tables: [{ name: "people", rows: null, moreRows: false }],
      moreTables: true,
    };
    expect(DatabaseContents.parseListing(listing)).toEqual(listing);
    const rows = {
      type: "rows" as const,
      columns: ["name", "photo"],
      rows: [
        ["Sam", { blob: 3 }],
        [null, null],
      ],
      moreRows: false,
      moreColumns: true,
    };
    expect(DatabaseContents.parseRows(rows)).toEqual(rows);
    expect(DatabaseContents.parseRows({ type: "unreadable" })).toEqual({
      type: "unreadable",
    });
  });

  it("refuses anything else", () => {
    for (const value of [
      null,
      { type: "tables", tables: [{ name: 1 }], moreTables: false },
      { type: "tables", tables: [], moreTables: "no" },
    ])
      expect(DatabaseContents.parseListing(value)).toBeNull();
    for (const value of [
      {
        type: "rows" as const,
        columns: [1],
        rows: [],
        moreRows: false,
        moreColumns: false,
      },
      {
        type: "rows" as const,
        columns: [],
        rows: [[1]],
        moreRows: false,
        moreColumns: false,
      },
      {
        type: "rows" as const,
        columns: [],
        rows: [[{ blob: -1 }]],
        moreRows: false,
        moreColumns: false,
      },
    ])
      expect(DatabaseContents.parseRows(value)).toBeNull();
  });
});
