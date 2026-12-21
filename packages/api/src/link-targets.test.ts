import { expect, test } from "bun:test";
import { LinkTargets } from "./link-targets";

const valid = (paths: string[]) => {
  const parsed = LinkTargets.parse(paths);
  if (parsed.kind === "invalid") throw new Error(parsed.reason);
  return parsed.targets;
};

test("a link's targets are at least one item, each once, none inside another, in path order", () => {
  expect([...valid(["b", "a/b", "a-b", "a/bc"])]).toEqual([
    "a-b",
    "a/b",
    "a/bc",
    "b",
  ]);
  expect(LinkTargets.parse([])).toMatchObject({ kind: "invalid" });
  expect(LinkTargets.parse(["a", "a"])).toEqual({
    kind: "invalid",
    reason: '"a" is listed more than once.',
  });
  expect(LinkTargets.parse(["a/b/c", "a"])).toEqual({
    kind: "invalid",
    reason: '"a/b/c" is inside "a", which is shared already.',
  });
  expect(LinkTargets.parse(["", "a"])).toEqual({
    kind: "invalid",
    reason: '"a" is inside the drive, which is shared already.',
  });
  expect([...valid([""])]).toEqual([""]);
});

test("stored targets keep the outermost of those moves placed inside another", () => {
  expect([...(LinkTargets.fromStored(["a/b", "a", "c", "c"]) ?? [])]).toEqual([
    "a",
    "c",
  ]);
  expect(LinkTargets.fromStored([])).toBeNull();
});

test("a path is covered by the target it is at or inside, not by a sibling sharing a prefix", () => {
  const targets = valid(["a/b", "notes.txt"]);
  expect(LinkTargets.covering(targets, "a/b")).toBe("a/b");
  expect(LinkTargets.covering(targets, "a/b/c.txt")).toBe("a/b");
  expect(LinkTargets.covering(targets, "a/bc")).toBeUndefined();
  expect(LinkTargets.covering(targets, "a")).toBeUndefined();
  expect(LinkTargets.covering(targets, "notes.txt.bak")).toBeUndefined();
  expect(LinkTargets.label(targets)).toBe("a/b and 1 other item");
  expect(LinkTargets.others(targets)).toEqual({ others: 1 });
  expect(LinkTargets.others(valid(["a"]))).toEqual({});
});
