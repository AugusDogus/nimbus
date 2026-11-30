import { expect, test } from "bun:test";
import { ListGrouping } from "./list-grouping";

const prefs = (
  groupLists: boolean,
  listGrouping: Parameters<typeof ListGrouping.resolve>[0]["listGrouping"] = {},
) => ({ groupLists, listGrouping });

test("a list without a choice of its own follows the default", () => {
  expect(ListGrouping.resolve(prefs(true), "recent")).toBe("group");
  expect(ListGrouping.resolve(prefs(false), "recent")).toBe("none");
  expect(ListGrouping.choice(prefs(false), "recent")).toBe("default");
});

test("a list's own choice wins over the default either way", () => {
  const own = prefs(true, { shared: "none", starred: "group" });
  expect(ListGrouping.resolve(own, "shared")).toBe("none");
  expect(ListGrouping.resolve({ ...own, groupLists: false }, "starred")).toBe(
    "group",
  );
  expect(ListGrouping.choice(own, "shared")).toBe("none");
});

test("choosing changes one list's choice, and Default removes it", () => {
  const own = prefs(true, { shared: "none" });
  expect(ListGrouping.choose(own, "recent", "group")).toEqual({
    listGrouping: { shared: "none", recent: "group" },
  });
  expect(ListGrouping.choose(own, "shared", "default")).toEqual({
    listGrouping: {},
  });
});

test("the lists with their own choice keep the sidebar's order", () => {
  expect(
    ListGrouping.ownChoices(
      prefs(true, { starred: "none", files: "group", recent: "none" }),
    ),
  ).toEqual(["files", "recent", "starred"]);
});

test("stored choices parse only in their own shape", () => {
  expect(ListGrouping.parseChoices({ files: "none" })).toEqual({
    files: "none",
  });
  expect(ListGrouping.parseChoices({})).toEqual({});
  expect(ListGrouping.parseChoices({ files: "sideways" })).toBeNull();
  expect(ListGrouping.parseChoices({ trash: "none" })).toBeNull();
  expect(ListGrouping.parseChoices(["none"])).toBeNull();
  expect(ListGrouping.parseChoices(null)).toBeNull();
});
