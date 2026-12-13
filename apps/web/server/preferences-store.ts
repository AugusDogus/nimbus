import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import type { UserPreferences } from "@nimbus/api/context";
import type { Database } from "./db";
import { userPreferences } from "./db/schema";
import * as Preferences from "./implementation/preferences";

export const preferencesLayer = (database: Database) =>
  Layer.succeed(Preferences.Preferences, {
    read: (userId) =>
      check("read user preferences", () =>
        database
          .select()
          .from(userPreferences)
          .where(eq(userPreferences.userId, userId))
          .limit(1)
          .get(),
      ),
    write: (userId, preferences, updatedAt) =>
      check("save user preferences", () => {
        const fields = {
          view: preferences.view,
          sortField: preferences.sortField,
          sortDirection: preferences.sortDirection,
          groupLists: preferences.groupLists,
          listGrouping: JSON.stringify(preferences.listGrouping),
        };
        database
          .insert(userPreferences)
          .values({ userId, ...fields })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { ...fields, updatedAt: new Date(updatedAt) },
          })
          .run();
      }),
  });

export const createPreferencesStore = (database: Database) => {
  const layer = preferencesLayer(database);
  const effects = {
    get: (id: string) => Preferences.get(id).pipe(Effect.provide(layer)),
    set: (id: string, value: UserPreferences) =>
      Preferences.set(id, value).pipe(Effect.provide(layer)),
  };
  const run = <A>(effect: Effect.Effect<A, DriveFailure>) =>
    effect.pipe(
      Effect.mapError((error) => error.cause),
      Effect.runPromise,
    );
  return {
    effects,
    getUserPreferences: (id: string) => run(effects.get(id)),
    setUserPreferences: (id: string, value: UserPreferences) =>
      run(effects.set(id, value)),
  };
};
