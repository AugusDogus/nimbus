import { expect, test } from "bun:test";
import { EntryColumns } from "./entry-columns";

test("only names that more than one item has are repeated", () => {
  expect([
    ...EntryColumns.repeatedNames([
      { name: "notes.md" },
      { name: "README.md" },
      { name: "notes.md" },
      { name: "Budget.xlsx" },
      { name: "README.md" },
      { name: "notes.md" },
    ]),
  ]).toEqual(["notes.md", "README.md"]);
  // Names differ by case on most drives.
  expect(
    EntryColumns.repeatedNames([{ name: "Photos" }, { name: "photos" }]).size,
  ).toBe(0);
});
