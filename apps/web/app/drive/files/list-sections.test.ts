import { expect, test } from "bun:test";
import { ListSections } from "./list-sections";
import type { EntrySection } from "./entry-layout";

const titles = <T extends { name: string }>(sections: EntrySection<T>[]) =>
  sections
    .filter((section) => section.entries.length > 0)
    .map((section) => [
      section.title,
      section.entries.map((entry) => entry.name),
    ]);

test("a folder groups its folders before its files, each in the folder's order", () => {
  expect(
    titles(
      ListSections.byType([
        { name: "notes.md", type: "file" },
        { name: "Photos", type: "dir" },
        { name: "brief.pdf", type: "file" },
        { name: "Design", type: "dir" },
      ]),
    ),
  ).toEqual([
    ["Folders", ["Photos", "Design"]],
    ["Files", ["notes.md", "brief.pdf"]],
  ]);
});

test("a folder of one type only is one untitled group", () => {
  for (const entries of [
    [
      { name: "notes.md", type: "file" },
      { name: "brief.pdf", type: "file" },
    ],
    [{ name: "Photos", type: "dir" }],
  ])
    expect(ListSections.byType(entries)).toEqual([{ title: "", entries }]);
});

test("Recent groups items by the calendar day each was last opened", () => {
  // Sunday 29 November 2026, 3 pm, local time.
  const now = new Date(2026, 10, 29, 15).getTime();
  const at = (day: number, hour: number, month = 10, year = 2026) =>
    new Date(year, month, day, hour).getTime();
  const sections = ListSections.byDay(
    [
      { name: "notes.md", accessedAt: at(29, 8) },
      { name: "Budget.xlsx", accessedAt: at(28, 23) },
      { name: "brief.pdf", accessedAt: at(23, 9) },
      { name: "Photos", accessedAt: at(22, 18) },
      { name: "intro.mp4", accessedAt: at(2, 10) },
      { name: "logo.svg", accessedAt: at(30, 10, 9) },
      { name: "site.zip", accessedAt: at(29, 10, 10, 2025) },
    ],
    now,
  );
  expect(titles(sections)).toEqual([
    ["Today", ["notes.md"]],
    ["Yesterday", ["Budget.xlsx"]],
    ["Earlier this week", ["brief.pdf"]],
    ["Earlier this month", ["Photos", "intro.mp4"]],
    ["Older", ["logo.svg", "site.zip"]],
  ]);
  // The days keep their order whatever the list's order.
  expect(sections.map((section) => section.title)).toEqual([
    "Today",
    "Yesterday",
    "Earlier this week",
    "Earlier this month",
    "Older",
  ]);
});

test("Shared groups items by owner, by name, with the drive's own items last", () => {
  const sections = ListSections.byOwner([
    { name: "Recipes", owner: "Sam" },
    { name: "Team", owner: null },
    { name: "Budget.xlsx", owner: "Alex" },
    { name: "Design", owner: "Sam" },
  ]);
  expect(titles(sections)).toEqual([
    ["Alex", ["Budget.xlsx"]],
    ["Sam", ["Recipes", "Design"]],
    ["Files", ["Team"]],
  ]);
  expect(sections.map((section) => section.mark)).toEqual([
    "person",
    "person",
    undefined,
  ]);
});

test("Starred groups items by the folder below Files they are in, shared items last", () => {
  const entry = (path: string) => ({
    name: path.split("/").pop() ?? path,
    path,
  });
  // An account whose top folder, its home, reads as Files.
  expect(
    titles(
      ListSections.byFolder(
        [
          entry("users/sam/Projects/Website/notes.md"),
          entry("users/sam/Budget.xlsx"),
          entry("users/sam/Projects"),
          entry("team/Design"),
          entry("users/sam/Archive/2025/brief.pdf"),
        ],
        "users/sam",
      ),
    ),
  ).toEqual([
    ["Archive", ["brief.pdf"]],
    ["Files", ["Budget.xlsx", "Projects"]],
    ["Projects", ["notes.md"]],
    ["Shared with you", ["Design"]],
  ]);
  // An account that sees the whole drive shares nothing from outside it.
  expect(
    titles(
      ListSections.byFolder([entry("team/Design"), entry("notes.md")], ""),
    ),
  ).toEqual([
    ["Files", ["notes.md"]],
    ["team", ["Design"]],
  ]);
});
