import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, resolve, io, DriveFailure } from "@nimbus/api/drive-runtime";
import { LibraryDenied } from "../contracts/library";
import * as Settings from "../implementation/library-settings";
import { ownerResult, runLibrary } from "./library-run";
import { lstat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Access } from "@nimbus/api/access";
import { auditUser, recordAudit } from "@nimbus/api/audit";
import { DriveRoot } from "@nimbus/api/drive-root";
import { Homes } from "@nimbus/api/homes";
import { isFsError, driveLayer } from "@nimbus/api/safe-path";
import { libraries, libraryFolders } from "../db/library-schema";
import type { LibraryContext } from "./library-context";
import { PairedDevices } from "./paired-devices";
import { Transfers } from "./transfers";

/** A library as its owner's Settings shows it. */
export type Library = {
  id: string;
  title: string;
  folders: string[];
  /** The live devices paired to it. */
  devices: { id: string; name: string }[];
  createdAt: number;
};

export type LibraryRefusal = LibraryDenied["error"];

export type LibraryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: LibraryRefusal };

export type LibraryInput = { title: string; folders: readonly string[] };

const refuse = <T>(error: LibraryRefusal): LibraryResult<T> => ({
  ok: false,
  error,
});
const nameOf = (path: string) => DriveRoot.nameOf(path);

/**
 * Why `path` cannot be a folder of `access.user`'s library, or null when it can: the drive root,
 * a home-folder container or a folder above one, another account's home, a folder the account
 * may not share, and anything that is not an existing folder are refused.
 */
const folder = Effect.fn("LibrarySettings.folder")(function* (
  ctx: Pick<LibraryContext, "drive">,
  access: Access,
  requested: string,
) {
  const { relative: path } = yield* resolve(requested).pipe(
    Effect.provide(driveLayer),
    Effect.catchTags({
      PathError: (error) =>
        new LibraryDenied({
          error: {
            kind: error.code === "FORBIDDEN" ? "forbidden" : "invalid",
            message: `${error.message} Nothing was saved.`,
          },
        }),
    }),
  );
  const refused = (message: string) =>
    new LibraryDenied({ error: { kind: "forbidden", message } });
  if (path === "")
    return yield* refused(
      `${DriveRoot.label}, the top of the drive, cannot be a library folder. Choose the folders whose files the library should offer. Nothing was saved.`,
    );
  if ((yield* Homes.exposedByEffect(ctx.drive, path)).containers.length)
    return yield* refused(
      `"${nameOf(path)}" holds every account's home folder, so it cannot be a library folder. Choose a folder inside it. Nothing was saved.`,
    );
  const homes = yield* io("check library homes", () => ctx.drive.listHomes());
  if (
    homes.some(
      (home) => home.userId !== access.user.id && Homes.covers(home.path, path),
    )
  )
    return yield* refused(
      `"${nameOf(path)}" is in another account's home folder, so it cannot be in your library. Nothing was saved.`,
    );
  // The rule for public links: only someone who may share a folder may hand it to a device.
  if (!access.can(path, "admin"))
    return yield* refused(
      `You can add only folders you can share, and you cannot share "${nameOf(path)}". Ask its owner for sharing access. Nothing was saved.`,
    );
  const stats = yield* resolve(path).pipe(
    Effect.provide(driveLayer),
    Effect.flatMap(({ absolute }) =>
      io("check library folder", () => lstat(absolute)),
    ),
    Effect.catchTags({
      PathError: (cause) =>
        new DriveFailure({ operation: "recheck library folder", cause }),
      DriveFailure: (failure) =>
        isFsError(failure.cause, "ENOENT") ||
        isFsError(failure.cause, "ENOTDIR")
          ? new LibraryDenied({
              error: {
                kind: "not_found",
                message: `"${nameOf(path)}" no longer exists. Choose another folder. Nothing was saved.`,
              },
            })
          : failure,
    }),
  );
  if (!stats.isDirectory())
    return yield* new LibraryDenied({
      error: {
        kind: "invalid",
        message: `"${nameOf(path)}" is not a folder. Choose a folder. Nothing was saved.`,
      },
    });
  return path;
});

const folderRefusal = (...args: Parameters<typeof folder>) =>
  folder(...args).pipe(
    Effect.map((path) => ({ path })),
    Effect.catchTags({
      LibraryDenied: ({ error }) => Effect.succeed({ refusal: error }),
    }),
    runLibrary,
  );

const libraryTarget = (id: string, title: string) => ({
  type: "library" as const,
  id,
  label: title,
});

/** The live devices of each of `libraryIds`, by library. */
function liveDevices(
  ctx: Pick<LibraryContext, "db" | "now">,
  ownerId: string,
  libraryIds: string[],
) {
  return PairedDevices.list(ctx, ownerId)
    .filter((device) => libraryIds.includes(device.library.id))
    .reverse()
    .map((device) => ({
      id: device.id,
      name: device.name,
      libraryId: device.library.id,
    }));
}

type SettingsContext = Pick<LibraryContext, "db" | "drive" | "now">;

function insert(
  ctx: SettingsContext,
  access: Access,
  { title, folders }: LibraryInput,
) {
  const id = `lib_${randomBytes(16).toString("base64url")}`;
  const now = ctx.now();
  ctx.db.transaction((tx) => {
    tx.insert(libraries)
      .values({
        id,
        ownerId: access.user.id,
        title: title,
        createdAt: now,
        updatedAt: now,
        catalogChangedAt: now,
      })
      .run();
    tx.insert(libraryFolders)
      .values(
        folders.map((path, position) => ({
          libraryId: id,
          path,
          position,
          addedAt: now,
        })),
      )
      .run();
  });
  recordAudit({
    action: "library.created",
    actor: auditUser(access.user),
    target: libraryTarget(id, title),
    details: { folders: folders.join(", ") },
  });
  return { id };
}

// Confirmation and replacement must stay in the same synchronous turn as the live-device read.
function replace(
  ctx: SettingsContext,
  access: Access,
  library: { id: string; title: string },
  input: LibraryInput & { acknowledgedDevices: readonly string[] },
): LibraryResult<{ id: string }> {
  const { folders, title } = input;
  const previous = Libraries.folders(ctx, library.id);
  const added = folders.filter((path) => !previous.includes(path));
  const removed = previous.filter((path) => !folders.includes(path));
  const devices = liveDevices(ctx, access.user.id, [library.id]);
  const acknowledged = new Set(input.acknowledgedDevices);
  if (added.length && devices.some((device) => !acknowledged.has(device.id)))
    return refuse({
      kind: "confirm_devices",
      devices: devices.map((device) => device.name),
      message: `Adding ${added.length === 1 ? "this folder" : "these folders"} shares ${added.length === 1 ? "its" : "their"} files with ${devices.length === 1 ? "a device" : `${devices.length} devices`} already paired to this library: ${devices.map((device) => device.name).join(", ")}. Confirm to save. Nothing was saved.`,
    });
  const now = ctx.now();
  ctx.db.transaction((tx) => {
    tx.update(libraries)
      .set({ title: title, updatedAt: now })
      .where(eq(libraries.id, library.id))
      .run();
    // Rewritten in the new order; folders kept keep when they were added and first scanned.
    const kept = new Map(
      tx
        .select()
        .from(libraryFolders)
        .where(eq(libraryFolders.libraryId, library.id))
        .all()
        .map((folder) => [folder.path, folder]),
    );
    tx.delete(libraryFolders)
      .where(eq(libraryFolders.libraryId, library.id))
      .run();
    tx.insert(libraryFolders)
      .values(
        folders.map((path, position) => ({
          libraryId: library.id,
          path,
          position,
          addedAt: kept.get(path)?.addedAt ?? now,
          scannedAt: kept.get(path)?.scannedAt ?? null,
        })),
      )
      .run();
  });
  Transfers.libraryChanged(library.id);
  recordAudit({
    action: "library.updated",
    actor: auditUser(access.user),
    target: libraryTarget(library.id, title),
    details: {
      ...(library.title !== title && { previousTitle: library.title }),
      foldersAdded: added.join(", "),
      foldersRemoved: removed.join(", "),
      pairedDevices: devices.length,
    },
  });
  return { ok: true, value: { id: library.id } };
}

const settingsLayer = (ctx: SettingsContext) =>
  Layer.succeed(Settings.LibrarySettings, {
    folder: (access, requested) => folder(ctx, access, requested),
    owned: (owner, id) =>
      check("read owned library", () =>
        ctx.db
          .select()
          .from(libraries)
          .where(and(eq(libraries.id, id), eq(libraries.ownerId, owner)))
          .get(),
      ),
    insert: (access, input) =>
      check("create library", () => insert(ctx, access, input)),
    replace: (access, library, input) =>
      check("update library", () => replace(ctx, access, library, input)).pipe(
        Effect.flatMap((result) =>
          result.ok
            ? Effect.succeed(result.value)
            : new LibraryDenied({ error: result.error }),
        ),
      ),
  });

const createEffect = (
  ctx: SettingsContext,
  ...args: Parameters<typeof Settings.create>
) => Settings.create(...args).pipe(Effect.provide(settingsLayer(ctx)));
const updateEffect = (
  ctx: SettingsContext,
  ...args: Parameters<typeof Settings.update>
) => Settings.update(...args).pipe(Effect.provide(settingsLayer(ctx)));

export const Libraries = {
  folderRefusal,

  /** The libraries of `ownerId`, oldest first. */
  list(ctx: Pick<LibraryContext, "db" | "now">, ownerId: string): Library[] {
    const owned = ctx.db
      .select()
      .from(libraries)
      .where(eq(libraries.ownerId, ownerId))
      .orderBy(asc(libraries.createdAt), asc(libraries.id))
      .all();
    const ids = owned.map((library) => library.id);
    const folders = ids.length
      ? ctx.db
          .select()
          .from(libraryFolders)
          .where(inArray(libraryFolders.libraryId, ids))
          .orderBy(asc(libraryFolders.position))
          .all()
      : [];
    const devices = liveDevices(ctx, ownerId, ids);
    return owned.map((library) => ({
      id: library.id,
      title: library.title,
      createdAt: library.createdAt,
      folders: folders
        .filter((folder) => folder.libraryId === library.id)
        .map((folder) => folder.path),
      devices: devices
        .filter((device) => device.libraryId === library.id)
        .map(({ id, name }) => ({ id, name })),
    }));
  },

  /** The folders of library `id`, in its owner's order. */
  folders(ctx: Pick<LibraryContext, "db">, id: string) {
    return ctx.db
      .select({ path: libraryFolders.path })
      .from(libraryFolders)
      .where(eq(libraryFolders.libraryId, id))
      .orderBy(asc(libraryFolders.position))
      .all()
      .map((row) => row.path);
  },

  createEffect,
  updateEffect,
  create: (
    ...args: Parameters<typeof createEffect>
  ): Promise<LibraryResult<{ id: string }>> =>
    ownerResult(createEffect(...args)),
  update: (
    ...args: Parameters<typeof updateEffect>
  ): Promise<LibraryResult<{ id: string }>> =>
    ownerResult(updateEffect(...args)),
  /** Delete library `id`, disconnecting its devices. Its files stay where they are. */
  remove(
    ctx: Pick<LibraryContext, "db" | "now">,
    access: Access,
    impersonated: boolean,
    id: string,
  ): LibraryResult<{ devicesDisconnected: number }> {
    if (impersonated) return refuse(Settings.impersonated.error);
    const [library] = ctx.db
      .select()
      .from(libraries)
      .where(and(eq(libraries.id, id), eq(libraries.ownerId, access.user.id)))
      .all();
    if (!library) return refuse(Settings.notFound.error);
    const devicesDisconnected = PairedDevices.revokeLibrary(
      ctx,
      library.id,
      access.user,
    );
    ctx.db.delete(libraries).where(eq(libraries.id, library.id)).run();
    Transfers.libraryDeleted(library.id);
    recordAudit({
      action: "library.deleted",
      actor: auditUser(access.user),
      target: libraryTarget(library.id, library.title),
      details: { devicesDisconnected },
    });
    return { ok: true, value: { devicesDisconnected } };
  },
} as const;
