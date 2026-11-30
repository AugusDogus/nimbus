import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "./connection";
import { homeContainers } from "./schema";
import { migrateDatabase } from "./migrate-database";

let opened: ReturnType<typeof openDatabase>;
beforeEach(() => {
  opened = openDatabase(":memory:");
  migrateDatabase(opened.sqlite);
});
afterEach(() => {
  opened.sqlite.close();
});

test("each statement drizzle runs is compiled once, then reused", async () => {
  const find = (path: string) =>
    opened.db
      .select()
      .from(homeContainers)
      .where(eq(homeContainers.path, path))
      .all();
  opened.db.insert(homeContainers).values({ path: "a", createdAt: 1 }).run();
  opened.db.insert(homeContainers).values({ path: "b", createdAt: 2 }).run();
  const prepare = spyOn(opened.sqlite, "prepare");
  expect(find("a")).toEqual([{ path: "a", createdAt: 1 }]);
  expect(find("b")).toEqual([{ path: "b", createdAt: 2 }]);
  expect(await opened.db.select().from(homeContainers)).toHaveLength(2);
  const [first, second, other] = prepare.mock.results.map(
    (result) => result.value,
  );
  expect(second).toBe(first);
  expect(other).not.toBe(first);
});

test("a statement prepared with bindings is its own", () => {
  const unbound = opened.sqlite.prepare<{ n: number }, [number]>(
    "SELECT ?1 AS n",
  );
  const bound = opened.sqlite.prepare("SELECT ?1 AS n", [2]);
  expect(opened.sqlite.prepare("SELECT ?1 AS n")).toBe(unbound);
  expect(bound).not.toBe(unbound);
  expect(bound.get()).toEqual({ n: 2 });
  expect(unbound.get(1)).toEqual({ n: 1 });
});
