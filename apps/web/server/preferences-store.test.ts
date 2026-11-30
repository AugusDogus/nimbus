import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database as SQLite } from "bun:sqlite";
import type { PreferencesStore, UserPreferences } from "@nimbus/api/context";
import { createTestDatabase } from "./db/testing";
import { createPreferencesStore } from "./preferences-store";

let client: SQLite;
let store: PreferencesStore;

beforeEach(() => {
  const opened = createTestDatabase();
  client = opened.sqlite;
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('sam', 'Sam', 'sam@example.test', 'admin')",
  );
  store = createPreferencesStore(opened.db);
});
afterEach(() => {
  client.close();
});

const prefs: UserPreferences = {
  view: "list",
  sortField: "name",
  sortDirection: "asc",
  groupLists: true,
  listGrouping: {},
};

test("an account without saved preferences has none", async () => {
  expect(await store.getUserPreferences("sam")).toBeNull();
});

test("the grouping default and each list's own choice survive a reload", async () => {
  await store.setUserPreferences("sam", {
    ...prefs,
    groupLists: false,
    listGrouping: { recent: "group", files: "none" },
  });
  expect(await store.getUserPreferences("sam")).toEqual({
    ...prefs,
    groupLists: false,
    listGrouping: { recent: "group", files: "none" },
  });
  // Saving again replaces the choices: a list back on the default has none of its own.
  await store.setUserPreferences("sam", { ...prefs, listGrouping: {} });
  expect(await store.getUserPreferences("sam")).toEqual(prefs);
});
