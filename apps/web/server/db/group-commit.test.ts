import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Database as SQLite } from "bun:sqlite";
import { eq } from "drizzle-orm";
import type { Database } from "./connection";
import { GroupCommit, type Transaction } from "./group-commit";
import { groupMembers, homeContainers } from "./schema";
import { createTestDatabase } from "./testing";

let client: SQLite;
let database: Database;

beforeEach(() => {
  const opened = createTestDatabase();
  client = opened.sqlite;
  database = opened.db;
});
afterEach(() => {
  client.close();
});

const add =
  (path: string) =>
  (tx: Parameters<Parameters<Database["transaction"]>[0]>[0]) =>
    tx.insert(homeContainers).values({ path, createdAt: 1 }).run();
const stored = () =>
  database
    .select({ path: homeContainers.path })
    .from(homeContainers)
    .all()
    .map((row) => row.path)
    .sort();

test("writes started together commit in one transaction, each resolving once it is committed", async () => {
  const transactions = spyOn(database, "transaction");
  const group = GroupCommit.create(database);
  const writes = ["a", "b", "c"].map((path) => group.run(add(path)));
  // Nothing runs until the event loop turns, so writes started meanwhile join the same commit.
  expect(stored()).toEqual([]);
  await Promise.all(writes);
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(stored()).toEqual(["a", "b", "c"]);
});

test("a write that throws rolls back only its own changes and rejects only its own caller", async () => {
  const group = GroupCommit.create(database);
  const failing = group.run((tx) => {
    add("lost")(tx);
    throw new Error("refused");
  });
  const [kept, refused, alsoKept] = await Promise.allSettled([
    group.run(add("a")),
    failing,
    group.run((tx) => {
      add("b")(tx);
      return tx
        .select()
        .from(homeContainers)
        .where(eq(homeContainers.path, "lost"))
        .all().length;
    }),
  ]);
  expect(kept.status).toBe("fulfilled");
  expect(refused).toMatchObject({
    status: "rejected",
    reason: { message: "refused" },
  });
  // The later write in the same transaction no longer sees the rolled-back row.
  expect(alsoKept).toEqual({ status: "fulfilled", value: 0 });
  expect(stored()).toEqual(["a", "b"]);
});

test("a write that returns a promise is rolled back and refused, not committed half done", async () => {
  const group = GroupCommit.create(database);
  let settled = false;
  const later = async (tx: Transaction) => {
    add("lost")(tx);
    await Promise.resolve();
    settled = true;
    throw new Error("failed after writing");
  };
  // @ts-expect-error A write must be synchronous; the type refuses one returning a promise.
  const refused = group.run(later);
  const kept = group.run(add("a"));
  await expect(refused).rejects.toThrow("synchronous");
  await kept;
  expect(stored()).toEqual(["a"]);
  // Its own failure, after the savepoint, surfaces nowhere unhandled.
  await Promise.resolve();
  expect(settled).toBe(true);
});

test("a long group commits in parts, letting the event loop run between them", async () => {
  const transactions = spyOn(database, "transaction");
  const group = GroupCommit.create(database, { budgetMs: 0 });
  const order: string[] = [];
  const writes = ["a", "b", "c"].map((path) =>
    group.run((tx) => {
      order.push(path);
      add(path)(tx);
    }),
  );
  setImmediate(() => order.push("other work"));
  await Promise.all(writes);
  // With no time budget each write is its own part, and other work runs between parts.
  expect(transactions).toHaveBeenCalledTimes(3);
  expect(order.indexOf("other work")).toBeGreaterThan(0);
  expect(order.indexOf("other work")).toBeLessThan(order.length - 1);
  expect(stored()).toEqual(["a", "b", "c"]);
});

test("when the commit fails, every write in it is rejected and nothing is kept", async () => {
  const group = GroupCommit.create(database);
  const outcomes = await Promise.allSettled([
    group.run(add("a")),
    // A foreign key checked only at commit, which then fails for the whole transaction.
    group.run((tx) => {
      client.run("PRAGMA defer_foreign_keys = ON");
      tx.insert(groupMembers)
        .values({ groupId: "missing", userId: "missing" })
        .run();
    }),
  ]);
  expect(
    outcomes.map((outcome) =>
      outcome.status === "rejected" && outcome.reason instanceof Error
        ? outcome.reason.message
        : outcome.status,
    ),
  ).toEqual(["FOREIGN KEY constraint failed", "FOREIGN KEY constraint failed"]);
  expect(client.inTransaction).toBe(false);
  expect(stored()).toEqual([]);
  // The next group starts afresh.
  await group.run(add("b"));
  expect(stored()).toEqual(["b"]);
});

test("when the transaction cannot begin, every write waiting for it is rejected", async () => {
  const group = GroupCommit.create(database);
  const failure = new Error("disk I/O error");
  const transactions = spyOn(database, "transaction").mockImplementationOnce(
    () => {
      throw failure;
    },
  );
  const outcomes = await Promise.allSettled([
    group.run(add("a")),
    group.run(add("b")),
  ]);
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(outcomes).toEqual([
    { status: "rejected", reason: failure },
    { status: "rejected", reason: failure },
  ]);
  expect(stored()).toEqual([]);
});

test("one group per database, shared by every store on it", () => {
  expect(GroupCommit.of(database)).toBe(GroupCommit.of(database));
});
