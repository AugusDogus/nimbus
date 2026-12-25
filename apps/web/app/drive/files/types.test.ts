import { describe, expect, it } from "bun:test";
import { FileEntry } from "./types";

const file: FileEntry = {
  name: "notes.txt",
  path: "projects/notes.txt",
  type: "file",
  permission: "write",
  fixed: false,
  mtime: null,
  size: null,
};
const folder: FileEntry = {
  ...file,
  name: "archive",
  path: "archive",
  type: "dir",
  permission: "admin",
};

describe("file move eligibility", () => {
  it("allows writable files and requires admin access to move folders", () => {
    expect(FileEntry.canMove(file)).toBe(true);
    expect(FileEntry.canMove(folder)).toBe(true);
    expect(FileEntry.canMove({ ...file, permission: "read" })).toBe(false);
    // Home folders, and the folder holding them, stay where they are.
    expect(FileEntry.canMove({ ...folder, fixed: true })).toBe(false);
    expect(FileEntry.canTrash({ ...folder, fixed: true })).toBe(false);
    expect(FileEntry.canTrash(folder)).toBe(true);
    expect(FileEntry.canMove({ ...folder, permission: "write" })).toBe(false);
    expect(FileEntry.canMove({ ...folder, path: "" })).toBe(false);
  });

  it("keeps only the outermost of selected items, since a folder's action covers its contents", () => {
    const at = (path: string, type = "file") => ({
      ...file,
      path,
      name: path.split("/").pop() ?? path,
      type,
    });
    const selected = [
      at("a", "dir"),
      at("a/b.txt"),
      at("a/c", "dir"),
      at("a/c/d.txt"),
      at("ab.txt"),
      at("x/y.txt"),
    ];
    expect(FileEntry.outermost(selected).map((entry) => entry.path)).toEqual([
      "a",
      "ab.txt",
      "x/y.txt",
    ]);
  });
});
