import type { UserPreferences } from "@nimbus/api/context";

import { db } from "./db";
import { createPreferencesStore } from "./preferences-store";

const defaultPreferences: UserPreferences = {
  view: "list",
  sortField: "name",
  sortDirection: "asc",
  groupLists: true,
  listGrouping: {},
};

export const preferencesStore = createPreferencesStore(db);

export const resolvePreferences = (
  stored: UserPreferences | null,
): UserPreferences => {
  return stored ?? defaultPreferences;
};
