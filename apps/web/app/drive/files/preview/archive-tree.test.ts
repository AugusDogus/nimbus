import { describe, expect, it } from "bun:test";
import { ArchiveTree } from "./archive-tree";

const file = (name: string, size = 1) => ({
  name,
  type: "file" as const,
  size,
  mtime: 0,
});

describe("ArchiveTree", () => {
  it("adds the folders an archive leaves out and sorts folders first", () => {
    const tree = ArchiveTree.build([
      file("b.txt"),
      file("Design/Photos/2.png"),
      file("Design/Photos/10.png"),
      file("a.txt"),
      { name: "Design", type: "dir", size: null, mtime: 5 },
    ]);
    expect(tree.map((node) => node.name)).toEqual(["Design", "a.txt", "b.txt"]);
    const [design] = tree;
    expect(design?.mtime).toBe(5);
    expect(design?.children[0]?.children.map((node) => node.name)).toEqual([
      "2.png",
      "10.png",
    ]);
    expect(design?.children[0]?.children[0]?.path).toBe("Design/Photos/2.png");
  });

  it("keeps the last of two entries with one path, as extracting would", () => {
    const tree = ArchiveTree.build([file("a.txt", 1), file("a.txt", 2)]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.size).toBe(2);
  });

  it("replaces an earlier file listed among folders and other files, and keeps a folder of the same name", () => {
    const tree = ArchiveTree.build([
      file("Design/a.txt", 1),
      file("Design/Sub/b.txt"),
      file("Design/c.txt", 3),
      file("Design//a.txt", 2),
      file("Design/Sub", 4),
    ]);
    expect(
      tree[0]?.children.map(({ name, type, size }) => [name, type, size]),
    ).toEqual([
      ["Sub", "dir", null],
      ["a.txt", "file", 2],
      ["c.txt", "file", 3],
      ["Sub", "file", 4],
    ]);
  });

  it("lists many files in one folder without comparing each with every other", () => {
    const items = Array.from({ length: 20_000 }, (_, index) =>
      file(`Photos/${index}.jpg`),
    );
    const started = performance.now();
    expect(ArchiveTree.build(items)[0]?.children).toHaveLength(20_000);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("enters a lone top folder, and lists what the folder entered holds", () => {
    const tree = ArchiveTree.build([
      file("Design/a.txt"),
      file("Design/Sub/b.txt"),
    ]);
    const trail = ArchiveTree.start(tree);
    expect(trail.map((node) => node.name)).toEqual(["Design"]);
    expect(ArchiveTree.inside(tree, trail).map((node) => node.name)).toEqual([
      "Sub",
      "a.txt",
    ]);
    expect(ArchiveTree.inside(tree, []).map((node) => node.name)).toEqual([
      "Design",
    ]);
    expect(ArchiveTree.total(tree)).toEqual({ files: 2, bytes: 2 });
    expect(
      ArchiveTree.start(ArchiveTree.build([file("a"), file("b")])),
    ).toEqual([]);
  });
});
