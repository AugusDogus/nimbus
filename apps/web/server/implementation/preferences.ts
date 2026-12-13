import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UserPreferences } from "@nimbus/api/context";
import { check, DriveFailure } from "@nimbus/api/drive-runtime";
import type { userPreferences } from "../db/schema";

type Row = Pick<typeof userPreferences.$inferSelect, keyof UserPreferences>;

export class Preferences extends Context.Service<
  Preferences,
  {
    readonly read: (
      userId: string,
    ) => Effect.Effect<Row | undefined, DriveFailure>;
    readonly write: (
      userId: string,
      value: UserPreferences,
      updatedAt: number,
    ) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/preferences") {}

const decodeGrouping = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

export const get = Effect.fn("Preferences.get")(function* (userId: string) {
  const store = yield* Preferences;
  const row = yield* store.read(userId);
  if (!row) return null;
  const listGrouping = yield* decodeGrouping(row.listGrouping).pipe(
    Effect.mapError(
      (cause) =>
        new DriveFailure({ operation: "decode saved list grouping", cause }),
    ),
  );
  return yield* check("validate saved preferences", () =>
    UserPreferences.parse({ ...row, listGrouping }),
  );
});

export const set = Effect.fn("Preferences.set")(function* (
  userId: string,
  value: UserPreferences,
) {
  const store = yield* Preferences;
  yield* store.write(userId, value, yield* Clock.currentTimeMillis);
  return value;
});
