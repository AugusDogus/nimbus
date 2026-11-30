import { eq } from "drizzle-orm";

import { UserPreferences, type PreferencesStore } from "@nimbus/api/context";

import type { Database } from "./db";
import { userPreferences } from "./db/schema";

/** Each account's preferences, one row per account, in `database`. */
export const createPreferencesStore = (
  database: Database,
): PreferencesStore => ({
  async getUserPreferences(userId) {
    const rows = await database
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      return null;
    }

    // Columns are plain text; only values the API accepted are ever written.
    const listGrouping: unknown = JSON.parse(row.listGrouping);
    return UserPreferences.parse({
      view: row.view,
      sortField: row.sortField,
      sortDirection: row.sortDirection,
      groupLists: row.groupLists,
      listGrouping,
    });
  },
  async setUserPreferences(userId, preferences) {
    await database
      .insert(userPreferences)
      .values({
        userId,
        view: preferences.view,
        sortField: preferences.sortField,
        sortDirection: preferences.sortDirection,
        groupLists: preferences.groupLists,
        listGrouping: JSON.stringify(preferences.listGrouping),
      })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: {
          view: preferences.view,
          sortField: preferences.sortField,
          sortDirection: preferences.sortDirection,
          groupLists: preferences.groupLists,
          listGrouping: JSON.stringify(preferences.listGrouping),
          updatedAt: new Date(),
        },
      });

    return preferences;
  },
});
