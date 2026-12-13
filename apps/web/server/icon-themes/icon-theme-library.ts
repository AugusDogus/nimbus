import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { refused } from "../implementation/appearance";
import { runLibrary } from "./runtime";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { IconChoice } from "@/lib/icon-choice";
import {
  BuiltInIconThemes,
  defaultIconTheme,
  type BuiltInIconTheme,
} from "@/lib/icon-themes";
import { db } from "../db";
import { importedIconTheme, userAppearance } from "../db/schema";
import { getConfigRoot } from "../storage-paths";
import {
  BuiltInIconThemeSources,
  isThemedBuiltIn,
} from "./built-in-icon-themes";
import { IconThemeFiles } from "./icon-theme-files";

/**
 * The icon sets an account can use and the one it chose. Built-in sets are shared by every
 * account; the server answers with the URL of the chosen set's manifest.
 */
const themeUrl = (theme: string, file: string) =>
  `/api/icon-themes/${encodeURIComponent(theme)}/${file}`;

export type IconSetOption = {
  id: string;
  name: string;
  credit: string | null;
  homepage: string | null;
  /** Where to read the set's licence, when it ships one. */
  licence: string | null;
  /** `download`: a built-in set fetched from Open VSX the first time it is chosen. */
  state: "ready" | "download" | "unavailable";
  manifest: string | null;
  /** Why the set cannot be used, when it cannot. */
  problem: string | null;
  /** Imported by this account, which can remove it. */
  imported: boolean;
};

export type LibraryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Where an imported set's files live. Ids are Nimbus's own UUIDs, never names from the set. */
export const importedDirectory = (id: string) =>
  path.join(getConfigRoot(), "icon-themes", "imported", id);

const importedRow = (userId: string, theme: string) =>
  check("find imported icon set", () =>
    db
      .select()
      .from(importedIconTheme)
      .where(
        and(
          eq(importedIconTheme.id, theme),
          eq(importedIconTheme.userId, userId),
        ),
      )
      .get(),
  );

/** The directory of `theme` when the account may read it and it is on the server. */
const directoryEffect = Effect.fn("Appearance.directory")(function* (
  userId: string,
  theme: string,
) {
  if (isThemedBuiltIn(theme)) {
    const found = yield* BuiltInIconThemeSources.directoryEffect(theme, {
      install: false,
    });
    return found.ok ? found.value : null;
  }
  const row = yield* importedRow(userId, theme);
  return row ? importedDirectory(row.id) : null;
});

const served = (theme: string, folder: string) =>
  io("read icon set manifest", async () => {
    const manifest = await IconThemeFiles.manifest(folder);
    if (!manifest) return null;
    const licence = await Bun.file(path.join(folder, "LICENSE.txt")).exists();
    return {
      manifest: themeUrl(theme, manifest),
      licence: licence ? themeUrl(theme, "LICENSE.txt") : null,
    };
  });

/** What `theme` resolves to for the browser, or null when it is not on the server. */
const choice = Effect.fn("Appearance.choice")(function* (
  userId: string,
  theme: string,
): Effect.fn.Return<IconChoice | null, DriveFailure> {
  if (theme === "lucide") return { id: theme, manifest: null };
  const found = yield* directoryEffect(userId, theme);
  const files = found ? yield* served(theme, found) : null;
  return files ? { id: theme, manifest: files.manifest } : null;
});

const chosen = (userId: string) =>
  check("read selected icon set", () => {
    const row = db
      .select({ iconTheme: userAppearance.iconTheme })
      .from(userAppearance)
      .where(eq(userAppearance.userId, userId))
      .get();
    return row?.iconTheme ?? defaultIconTheme;
  });

/** The account's icon set. A set that is gone falls back to the default, then to Lucide. */
const currentEffect = Effect.fn("Appearance.current")(function* (
  userId: string,
): Effect.fn.Return<IconChoice, DriveFailure> {
  return (
    (yield* choice(userId, yield* chosen(userId))) ??
    (yield* choice(userId, defaultIconTheme)) ?? {
      id: "lucide",
      manifest: null,
    }
  );
});

const builtInOption = Effect.fn("Appearance.builtInOption")(function* (
  theme: BuiltInIconTheme,
): Effect.fn.Return<IconSetOption, DriveFailure> {
  const option = {
    id: theme.id,
    name: theme.name,
    credit: theme.credit,
    homepage: theme.homepage,
    imported: false,
  };
  if (!isThemedBuiltIn(theme.id))
    return {
      ...option,
      licence: null,
      state: "ready",
      manifest: null,
      problem: null,
    };
  const found = yield* BuiltInIconThemeSources.directoryEffect(theme.id, {
    install: false,
  });
  const files = found.ok ? yield* served(theme.id, found.value) : null;
  if (files) return { ...option, ...files, state: "ready", problem: null };
  return {
    ...option,
    licence: null,
    manifest: null,
    state: found.ok || found.error === null ? "download" : "unavailable",
    problem: found.ok ? null : found.error,
  };
});

const importedOptions = Effect.fn("Appearance.importedOptions")(function* (
  userId: string,
) {
  const rows = yield* check("list imported icons", () =>
    db
      .select()
      .from(importedIconTheme)
      .where(eq(importedIconTheme.userId, userId))
      .orderBy(asc(importedIconTheme.createdAt))
      .all(),
  );
  return yield* Effect.forEach(
    rows,
    (row) =>
      Effect.gen(function* (): Effect.fn.Return<IconSetOption, DriveFailure> {
        const files = yield* served(row.id, importedDirectory(row.id));
        return {
          id: row.id,
          name: row.name,
          credit: `${row.extension} on Open VSX${row.licence ? `, ${row.licence} license` : ""}`,
          homepage: null,
          licence: files?.licence ?? null,
          state: files ? "ready" : "unavailable",
          manifest: files?.manifest ?? null,
          problem: files
            ? null
            : "Its files are missing from the server. Remove it and import it again.",
          imported: true,
        };
      }),
    { concurrency: "unbounded" },
  );
});

/** Every set the account can choose, and which it chose. */
const listEffect = Effect.fn("Appearance.list")(function* (userId: string) {
  const sets = [
    ...(yield* Effect.forEach(BuiltInIconThemes.all, builtInOption, {
      concurrency: "unbounded",
    })),
    ...(yield* importedOptions(userId)),
  ];
  return { chosen: (yield* currentEffect(userId)).id, sets };
});

/** Removes an imported set and its files. An account using it falls back to the default. */
const removeEffect = Effect.fn("Appearance.remove")(function* (
  userId: string,
  theme: string,
) {
  const row = yield* importedRow(userId, theme);
  if (!row)
    return yield* refused(
      "This icon set is not one you imported, so it was not removed.",
    );
  yield* check("remove imported icon set", () =>
    db
      .delete(importedIconTheme)
      .where(
        and(
          eq(importedIconTheme.id, row.id),
          eq(importedIconTheme.userId, userId),
        ),
      )
      .run(),
  );
  yield* io("remove imported icon files", () =>
    IconThemeFiles.remove(importedDirectory(row.id)),
  );
  return null;
}, Effect.uninterruptible);

/** Saves the account's set, downloading a built-in set the server does not have yet. */
const chooseEffect = Effect.fn("Appearance.choose")(function* (
  userId: string,
  theme: string,
) {
  if (isThemedBuiltIn(theme)) {
    const installed = yield* BuiltInIconThemeSources.directoryEffect(theme, {
      install: true,
    });
    if (!installed.ok)
      return yield* refused(
        installed.error ??
          "This icon set is not on the server. Choose another set.",
      );
  }
  const resolved = yield* choice(userId, theme);
  if (!resolved)
    return yield* refused(
      "This icon set is no longer on the server. Choose another set. Your current icons are unchanged.",
    );
  const now = yield* Clock.currentTimeMillis;
  yield* check("select icon set", () =>
    db
      .insert(userAppearance)
      .values({ userId, iconTheme: theme })
      .onConflictDoUpdate({
        target: userAppearance.userId,
        set: { iconTheme: theme, updatedAt: new Date(now) },
      })
      .run(),
  );
  return resolved;
});

const read = <A>(effect: Effect.Effect<A, DriveFailure>) =>
  effect.pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );

export const IconThemeLibrary = {
  directoryEffect,
  currentEffect,
  listEffect,
  chooseEffect,
  removeEffect,
  directory: (userId: string, theme: string) =>
    read(directoryEffect(userId, theme)),
  current: (userId: string) => read(currentEffect(userId)),
  list: (userId: string) => read(listEffect(userId)),
  choose: (userId: string, theme: string) =>
    runLibrary(chooseEffect(userId, theme)),
  remove: (userId: string, theme: string) =>
    runLibrary(removeEffect(userId, theme)),
} as const;
