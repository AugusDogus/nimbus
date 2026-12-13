import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import { check, io } from "@nimbus/api/drive-runtime";
import {
  refused,
  requireValue,
  makeImportGate,
} from "../implementation/appearance";
import { runLibrary } from "./runtime";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { count, eq } from "drizzle-orm";
import { db } from "../db";
import { importedIconTheme } from "../db/schema";
import { getConfigRoot } from "../storage-paths";
import { archiveLimits, IconThemeArchive } from "./icon-theme-archive";
import { IconThemeCompiler } from "./icon-theme-compiler";
import { IconThemeFiles } from "./icon-theme-files";
import { importedDirectory } from "./icon-theme-library";
import { OpenVsxClient } from "./open-vsx-client";

/**
 * Imports the file icon themes of an Open VSX extension for one account. The server downloads
 * the extension itself, checks it against the checksum Open VSX publishes, reads it under the
 * archive's caps, compiles each icon theme it contributes, and stores each under a directory
 * named by a fresh UUID. A theme that cannot be used (a font-based one, say) is skipped with
 * its reason; when none can, nothing is stored.
 */
export const maxImportedSets = 20;
const withImport = makeImportGate();

/** Removes imported directories no account owns any more, and staging left by a crash. */
const sweep = Effect.gen(function* () {
  const root = path.join(getConfigRoot(), "icon-themes", "imported");
  const names = yield* io("list imported icon sets", () => readdir(root)).pipe(
    Effect.catchTags({ DriveFailure: () => Effect.succeed([]) }),
  );
  const rows = yield* check("read icon set owners", () =>
    db.select({ id: importedIconTheme.id }).from(importedIconTheme).all(),
  );
  const owned = new Set(rows.map((row) => row.id));
  for (const name of names)
    if (!owned.has(name))
      yield* io("remove abandoned icon set", () =>
        IconThemeFiles.remove(path.join(root, name)),
      );
}).pipe(
  Effect.cachedWithTTL((exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  ),
  Effect.runSync,
);

export type ImportedSets = {
  added: { id: string; name: string }[];
  /** Themes the extension contributes that Nimbus could not use, with why. */
  skipped: string[];
};

const run = Effect.fn("Appearance.importExtension")(function* (
  userId: string,
  namespace: string,
  name: string,
) {
  yield* sweep;
  const existing = yield* check("count imported icon themes", () =>
    db
      .select({ total: count() })
      .from(importedIconTheme)
      .where(eq(importedIconTheme.userId, userId))
      .get(),
  );
  const room = maxImportedSets - (existing?.total ?? 0);
  if (room <= 0)
    return yield* refused(
      `You have imported ${maxImportedSets} icon sets, the most Nimbus keeps per account. Remove one and try again.`,
    );
  const downloaded = yield* OpenVsxClient.downloadEffect(namespace, name, {
    limit: archiveLimits.archiveBytes,
  });
  const archive = IconThemeArchive.read(downloaded.bytes);
  if (!archive.ok)
    return yield* refused(`${archive.error} Nothing was installed.`);
  const listed = yield* requireValue(
    IconThemeCompiler.contributions(archive.files),
  );
  const extension = `${downloaded.namespace}.${downloaded.name}@${downloaded.version}`;
  const result: ImportedSets = { added: [], skipped: [] };
  for (const contribution of listed.themes) {
    if (result.added.length >= room) {
      result.skipped.push(
        `${contribution.label}: you reached ${maxImportedSets} imported sets.`,
      );
      continue;
    }
    const themePath = IconThemeCompiler.themePath(contribution);
    const compiled = themePath
      ? IconThemeCompiler.compile(archive.files, { dark: themePath })
      : {
          ok: false as const,
          error: "Its theme file points outside the extension.",
        };
    if (!compiled.ok) {
      result.skipped.push(`${contribution.label}: ${compiled.error}`);
      continue;
    }
    const id = randomUUID();
    const directory = importedDirectory(id);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const written = yield* io("write imported icon set", () =>
          IconThemeFiles.write(directory, compiled.value),
        );
        yield* check("save imported icon set", () =>
          db
            .insert(importedIconTheme)
            .values({
              id,
              userId,
              name: contribution.label.slice(0, 200),
              extension,
              licence: listed.licence,
              bytes: written.bytes,
            })
            .run(),
        ).pipe(
          Effect.onError(() =>
            io("remove unstored icon set", () =>
              IconThemeFiles.remove(directory),
            ).pipe(
              Effect.catchTags({
                DriveFailure: (failure) => Effect.logError(failure),
              }),
            ),
          ),
        );
      }),
    );
    result.added.push({ id, name: contribution.label });
  }
  if (result.added.length === 0)
    return yield* refused(`${result.skipped.join(" ")} Nothing was installed.`);
  return result;
});

const importEffect = (userId: string, namespace: string, name: string) =>
  withImport(userId, run(userId, namespace, name));

export const IconThemeImport = {
  importEffect,
  importExtension: (...args: Parameters<typeof importEffect>) =>
    runLibrary(importEffect(...args)),
} as const;
