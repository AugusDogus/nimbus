import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Versions from "./implementation/versions";
import { check, io } from "./implementation/drive";
import type { FileVersion } from "./contracts/versions";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { DriveStore } from "./drive-store";
import { isFsError } from "./safe-path";
import { driveError } from "./drive-runtime";
import { DriveFile } from "./drive-file";
import { Staging } from "./staging";
import { VacantPath } from "./vacant-path";

/**
 * File versioning.
 *
 * When a file is replaced, its previous content is kept under
 * `<data root>/.nimbus/versions` on the same filesystem, by reflink where
 * possible and otherwise by hardlink when the file has not been written for a
 * minute, so preserving a version rarely copies the file's bytes (see `preserve`).
 *
 * History belongs to a file's path, like its links, grants and stars. Renames,
 * moves, trash and restore through Nimbus relocate it in the same transaction
 * that relocates those records (`DriveStore.movePath`, `addTrash`,
 * `restoreTrash`), so it follows the file, and a file replaced by another
 * program's save-by-rename keeps it. Paths, unlike inode numbers, are stable
 * on every supported filesystem, including Unraid user shares, whose inode
 * numbers change across reboots and when Mover relocates a file. Renames made
 * outside Nimbus leave history at the old path, as they leave links and grants.
 */
export type { FileVersion };

/**
 * Version records. Relocation under a path is not here: the drive store does
 * it inside the transactions that relocate sharing records.
 */
export type FileVersionStore = {
  add(version: FileVersion): Promise<void>;
  /** Newest first. */
  list(path: string): Promise<FileVersion[]>;
  get(id: string): Promise<FileVersion | null>;
  /** Remove records and return the ones that existed. */
  remove(ids: readonly string[]): Promise<FileVersion[]>;
  /** Remove and return the records at or under a path. */
  removeAt(path: string): Promise<FileVersion[]>;
  archivedBefore(cutoff: number): Promise<FileVersion[]>;
  /** Which of these ids still have records. */
  existing(ids: readonly string[]): Promise<Set<string>>;
};

export const versionRetention = {
  /** Versions kept per file; older ones are removed after each save. */
  maxCount: 25,
  /** Versions older than this are removed by hourly maintenance. */
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
} as const;

/**
 * Where the history of a trashed item's files lives until it is restored or
 * purged: the item's own location on disk. Drive paths can never start with
 * `.nimbus`, so trashed history never matches a live file.
 */
const trashLocation = (trashId: string) => `.nimbus/trash/${trashId}`;

const versionsDirectory = (dataRoot: string) =>
  path.join(dataRoot, ".nimbus", "versions");

function payloadPath(dataRoot: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id))
    throw new Error(`Invalid file version id "${id}". Expected a UUID.`);
  return path.join(versionsDirectory(dataRoot), id.slice(0, 2), id);
}

async function fileStats(absolute: string) {
  try {
    const stats = await lstat(absolute, { bigint: true });
    return stats.isFile() ? stats : null;
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return null;
    throw error;
  }
}

const unsupported = [
  "EXDEV",
  "EPERM",
  "EMLINK",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EINVAL",
  "ENOSYS",
];
const isUnsupported = (error: unknown) =>
  unsupported.some((code) => isFsError(error, code));

/**
 * A file not written for this long is taken to have no writer left, so its inode may become a
 * version by hardlink. A program that keeps a file open but idle for longer, then writes to it,
 * would still change that version; reflinks, preferred where the filesystem has them, never do.
 */
const quietBeforeLinkMs = 60 * 1000;

/**
 * Make `destination` hold `source`'s current content without copying bytes
 * where the filesystem allows. A reflink comes first: it shares extents but is
 * a separate inode, so a program still writing to the old file through an open
 * descriptor never changes the version. Without reflinks, a hardlink is used
 * when the inode has no other names (so no other path can edit it in place)
 * and has not been written recently (so no writer is likely to still hold it
 * open); otherwise the bytes are copied. The file is opened without following
 * symlinks first, and a hardlink, made by name, must name the opened inode.
 */
async function preserve(
  dataRoot: string,
  source: string,
  destination: string,
  now: number,
) {
  const opened = await DriveFile.openFile(source, dataRoot);
  try {
    try {
      await DriveFile.copyOpened(
        opened,
        destination,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE,
      );
      return "reflink" as const;
    } catch (error) {
      if (!isUnsupported(error)) throw error;
    }
    if (
      opened.stats.nlink === 1 &&
      opened.stats.mtimeMs < now - quietBeforeLinkMs
    ) {
      try {
        await link(source, destination);
        const linked = await lstat(destination);
        if (linked.dev === opened.stats.dev && linked.ino === opened.stats.ino)
          return "link" as const;
        await rm(destination, { force: true });
        throw DriveFile.swapped();
      } catch (error) {
        if (!isUnsupported(error)) throw error;
      }
    }
    await DriveFile.copyOpened(opened, destination, constants.COPYFILE_EXCL);
    return "copy" as const;
  } finally {
    await opened.handle.close();
  }
}

/** Payloads removed at once: purging a large folder's history removes thousands. */
const removalBatch = 256;

async function removePayloads(
  dataRoot: string,
  versions: readonly FileVersion[],
) {
  for (let start = 0; start < versions.length; start += removalBatch)
    await Promise.all(
      versions
        .slice(start, start + removalBatch)
        .map((version) =>
          rm(payloadPath(dataRoot, version.id), { force: true }),
        ),
    );
}

/** Remove the history at or under `location`, records and payloads. */
const discardEffect = Effect.fn("FileVersions.discard")(function* (
  store: FileVersionStore,
  dataRoot: string,
  location: string,
) {
  const records = yield* io("remove discarded version records", () =>
    store.removeAt(location),
  );
  yield* io("delete discarded version content", () =>
    removePayloads(dataRoot, records),
  );
}, Effect.uninterruptible);

/** What committing content needs from the drive store: version records, and claims of vacant paths. */
export type ContentDrive = Pick<
  DriveStore,
  "versions" | "claimVacant" | "caseVariants" | "hasRecordsNear"
>;

export type ReplacementResult =
  | { kind: "created" }
  /** `version` is null when the previous content was empty and not worth keeping. */
  | { kind: "replaced"; version: FileVersion | null };

/**
 * The single commit point for replacing a file's content. Moves `incoming`
 * over the file at `path` (relative to `dataRoot`) atomically, first
 * preserving the previous content as a version. Readers see either the old or
 * the new file, never neither. Call inside `mutateFiles` so the target cannot
 * change meanwhile.
 *
 * `incoming` is any complete regular file on the same filesystem as the
 * target: a staged upload, WebDAV PUT body, editor save or COPY, or a live
 * file moved over another one, whose own history the caller discards. If
 * preserving fails, nothing is replaced and `incoming` is left where it was.
 */
function commitReplacement(input: Versions.Replacement) {
  return replaceContent(input).pipe(
    Effect.mapError(driveError),
    Effect.runPromise,
  );
}

export function replaceContent(input: Versions.Replacement) {
  const { drive, dataRoot, path: relative, incoming } = input;
  const target = path.join(dataRoot, relative);
  return Versions.replace(input).pipe(
    Effect.provideService(Versions.Versions, {
      target,
      name: path.basename(target),
      id: Effect.sync(() => randomUUID()),
      maxCount: versionRetention.maxCount,
      stat: io("stat version target", () => fileStats(target)),
      claim: VacantPath.claimEffect(drive, { absolute: target, relative }),
      publish: io("publish replacement", () =>
        DriveFile.renameChecked(incoming, target, dataRoot),
      ),
      preserve: (id, now) =>
        io("preserve previous content", async () => {
          const payload = payloadPath(dataRoot, id);
          await mkdir(path.dirname(payload), { recursive: true });
          await preserve(dataRoot, target, payload, now);
        }),
      discard: (id) =>
        io("discard version payload", () =>
          rm(payloadPath(dataRoot, id), { force: true }),
        ),
      remove: (versions) =>
        io("remove expired payloads", () => removePayloads(dataRoot, versions)),
    }),
  );
}

/** History of the file at a drive path, newest first. */
const historyEffect = (store: FileVersionStore, relative: string) =>
  io("list file versions", () => store.list(relative));

const findEffect = Effect.fn("FileVersions.find")(function* (
  store: FileVersionStore,
  relative: string,
  id: string,
) {
  const version = yield* io("find previous version", () => store.get(id));
  return version?.path === relative
    ? { version, payload: (dataRoot: string) => payloadPath(dataRoot, id) }
    : null;
});

const restoreEffect = Effect.fn("FileVersions.restore")(function* (
  input: Omit<Versions.Replacement, "incoming" | "now"> & { id: string },
) {
  const { drive, dataRoot, path: relative, id, archivedBy } = input;
  const found = yield* findEffect(drive.versions, relative, id);
  if (!found) return { kind: "not-found" } as const;
  const staging = yield* io("find restore staging directory", () =>
    Staging.directoryFor(dataRoot, path.join(dataRoot, relative)),
  );
  return yield* Effect.acquireUseRelease(
    check("allocate restore path", () =>
      path.join(staging, `${randomUUID()}.restore`),
    ),
    (incoming) =>
      // The live file must have its own inode even when cloning is unsupported.
      io("stage saved version", () =>
        copyFile(
          found.payload(dataRoot),
          incoming,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        ),
      ).pipe(
        Effect.andThen(
          replaceContent({
            drive,
            dataRoot,
            path: relative,
            incoming,
            archivedBy,
          }),
        ),
        Effect.uninterruptible,
      ),
    (incoming) =>
      io("remove restore staging file", () => rm(incoming, { force: true })),
  );
});

const cleanupEffect = Effect.fn("FileVersions.cleanup")(function* (
  store: FileVersionStore,
  dataRoot: string,
  at?: number,
) {
  const now = at ?? (yield* Clock.currentTimeMillis);
  const expired = yield* io("find expired versions", () =>
    store.archivedBefore(now - versionRetention.maxAgeMs),
  );
  if (expired.length) {
    const removed = yield* io("remove expired records", () =>
      store.remove(expired.map((version) => version.id)),
    );
    yield* io("remove expired payloads", () =>
      removePayloads(dataRoot, removed),
    );
  }
  const shards = yield* io("list version shards", () =>
    readdir(versionsDirectory(dataRoot)),
  ).pipe(
    Effect.catchIf(
      ({ cause }) => isFsError(cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
  );
  for (const shard of shards) {
    const directory = path.join(versionsDirectory(dataRoot), shard);
    const entries = yield* io("list version payloads", () =>
      readdir(directory),
    );
    const ids = entries.filter((id) => /^[a-f0-9-]{36}$/.test(id));
    const known = yield* io("check version records", () => store.existing(ids));
    for (const id of ids) {
      if (known.has(id)) continue;
      const file = path.join(directory, id);
      // ctime moves when the payload is linked or written, unlike mtime.
      const stats = yield* io("inspect orphaned payload", () => lstat(file));
      if (stats.ctimeMs < now - 24 * 60 * 60 * 1000)
        yield* io("remove orphaned payload", () => rm(file, { force: true }));
    }
  }
});

const adapter =
  <T extends unknown[], A, E extends Parameters<typeof driveError>[0]>(
    operation: (...args: T) => Effect.Effect<A, E>,
  ) =>
  (...args: T) =>
    operation(...args).pipe(Effect.mapError(driveError), Effect.runPromise);

export const FileVersions = {
  trashLocation,
  commitReplacement,
  historyEffect,
  history: adapter(historyEffect),
  findEffect,
  find: adapter(findEffect),
  restoreEffect,
  restore: adapter(restoreEffect),
  discardEffect,
  discard: adapter(discardEffect),
  cleanupEffect,
  cleanup: adapter(cleanupEffect),
} as const;
