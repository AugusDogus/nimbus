import * as Context from "effect/Context";
import type { ThemePreferences, ThemeChange } from "@/lib/theme-preferences";
import * as Effect from "effect/Effect";
import { DriveRefusal, type DriveFailure } from "@nimbus/api/drive-runtime";
import type { LibraryResult } from "../icon-themes/icon-theme-library";

export const refused = (message: string) =>
  new DriveRefusal({ code: "BAD_REQUEST", message });

export const requireValue = <A>(result: LibraryResult<A>) =>
  result.ok ? Effect.succeed(result.value) : refused(result.error);

export const makeImportGate = () => {
  const running = new Set<string>();
  const claim = Effect.fn("Appearance.claimImport")(function* (userId: string) {
    if (running.has(userId) || running.size >= 2)
      return yield* refused(
        "Another icon set is still importing on this server. Wait for it to finish, then try again.",
      );
    running.add(userId);
  });
  return Effect.fn("Appearance.withImport")(function* <A, E, R>(
    userId: string,
    operation: Effect.Effect<A, E, R>,
  ) {
    return yield* Effect.acquireUseRelease(
      claim(userId),
      () => operation,
      () => Effect.sync(() => running.delete(userId)),
    );
  });
};

export class Colors extends Context.Service<
  Colors,
  {
    readonly get: (
      userId: string,
    ) => Effect.Effect<ThemePreferences | null, DriveFailure>;
    readonly change: (
      userId: string,
      change: ThemeChange,
    ) => Effect.Effect<LibraryResult<ThemePreferences>, DriveFailure>;
    readonly migrate: (
      userId: string,
      local: ThemePreferences,
    ) => Effect.Effect<ThemePreferences, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/appearance/Colors") {}

export const colorThemes = Effect.fn("Appearance.colorThemes")(function* (
  userId: string,
) {
  const colors = yield* Colors;
  return yield* colors.get(userId);
});

export const changeColorThemes = Effect.fn("Appearance.changeColorThemes")(
  function* (userId: string, change: ThemeChange) {
    const colors = yield* Colors;
    return yield* requireValue(yield* colors.change(userId, change));
  },
);

export const migrateColorThemes = Effect.fn("Appearance.migrateColorThemes")(
  function* (userId: string, local: ThemePreferences) {
    const colors = yield* Colors;
    return yield* colors.migrate(userId, local);
  },
);
