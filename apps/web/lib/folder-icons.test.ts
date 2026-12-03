import { expect, test } from "bun:test";
import { FolderIcons } from "./folder-icons";

const folderIcon = `${"a".repeat(32)}.svg`;
const sheetIcon = `${"b".repeat(32)}.png`;

test("reads what each entry resolves to in either scheme", () => {
  const icons = FolderIcons.parse({
    icons: { [folderIcon]: "<svg/>" },
    names: [folderIcon, sheetIcon],
    entries: {
      [FolderIcons.key("dir", "Design")]: [0, 0],
      [FolderIcons.key("file", "Budget.xlsx")]: [-1, 1],
    },
  });
  expect([...icons.pictures.keys()]).toEqual([folderIcon]);
  expect(icons.entries.get(FolderIcons.key("dir", "Design"))).toEqual({
    light: folderIcon,
    dark: folderIcon,
  });
  expect(icons.entries.get(FolderIcons.key("file", "Budget.xlsx"))).toEqual({
    light: null,
    dark: sheetIcon,
  });
  // A folder and a file of one name resolve on their own.
  expect(icons.entries.get(FolderIcons.key("file", "Design"))).toBeUndefined();
});

test("leaves out entries that name no listed icon, and names that are not icons", () => {
  const icons = FolderIcons.parse({
    icons: {},
    names: [folderIcon],
    entries: {
      [FolderIcons.key("file", "Notes.md")]: [0, 2],
      [FolderIcons.key("file", "Photos.jpg")]: [0.5, 0],
      [FolderIcons.key("file", "Sam.txt")]: [0],
    },
  });
  expect(icons.entries.size).toBe(0);
  expect(
    FolderIcons.parse({
      names: ["../secret.svg"],
      entries: { [FolderIcons.key("dir", "Design")]: [0, 0] },
    }).entries.size,
  ).toBe(0);
});

test("reads a response from before entries were resolved as pictures only", () => {
  const icons = FolderIcons.parse({ icons: { [folderIcon]: "<svg/>" } });
  expect(icons.pictures.size).toBe(1);
  expect(icons.entries.size).toBe(0);
});
