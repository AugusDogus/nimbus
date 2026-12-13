import * as Effect from "effect/Effect";
import type { PreferencesStore, UserPreferences } from "../context";
import { io } from "./drive";

const defaults: UserPreferences = {
  view: "list",
  sortField: "name",
  sortDirection: "asc",
  groupLists: true,
  listGrouping: {},
};

export const get = Effect.fn("Preferences.get")(function* (
  store: PreferencesStore,
  userId: string,
) {
  const stored = yield* (
    store.effects?.get(userId) ??
      io("read file preferences", () => store.getUserPreferences(userId))
  );
  return stored ?? defaults;
});

export const set = Effect.fn("Preferences.set")(
  (store: PreferencesStore, userId: string, value: UserPreferences) =>
    store.effects?.set(userId, value) ??
    io("save file preferences", () => store.setUserPreferences(userId, value)),
);
