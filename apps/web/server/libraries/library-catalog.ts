import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, io } from "@nimbus/api/drive-runtime";
import { makeCatalog, CatalogStore } from "../implementation/library-catalog";
import { runLibrary } from "./library-run";
import { EventLoopStalls } from "../event-loop-stalls";
import { createHmac, hkdfSync } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { getDataRoot } from "@nimbus/api/data-root";
import { DescriptorPath } from "@nimbus/api/descriptor-path";
import {
  isFsError,
  isWithinPath,
  isPathError,
  resolveSafePath,
} from "@nimbus/api/safe-path";
import { libraries, libraryFolders, libraryItems } from "../db/library-schema";
import { FileVersion } from "../file-version";
import { reconcileIntervalMs } from "../search-protocol";
import {
  CatalogIdentity,
  type CatalogMove,
  type ScannedFile,
} from "./catalog-identity";
import { HardLinks, type StagedNames } from "./hard-links";
import {
  LibraryAccess,
  type CatalogTarget,
  type LibraryItem,
} from "./library-access";
import type { LibraryContext } from "./library-context";

/**
 * Each library's catalog: the files under its folders, with persistent random ids and added
 * dates. The disk is the truth; the catalog is reconciled with it in one transaction per
 * library, writing only what changed, so a burst of files costs one commit rather than one per
 * file. Changes the file watcher reports mark libraries for a reconcile soon after; a periodic
 * pass, as for the search index, catches anything it missed. How rows follow renamed, moved
 * and returning files is in CatalogIdentity.
 */

/** Items one library may hold. Past this the library is refused, never truncated. */
export const MAX_LIBRARY_ITEMS = 2000;
/** How long a tombstone is kept for a file to come back, and how many one library keeps. */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TOMBSTONES = 2000;
/** How deep folders are read below a library folder. Deeper files are not listed. */
export const MAX_DEPTH = 32;
/** How long after a reported change a library is reconciled, so a burst settles first. */
const settleMs = 2000;
/** Files of one folder looked up at a time. */
const statBatch = 32;

export type CatalogScan =
  | {
      kind: "ok";
      /** The files, each marked whether its folder is scanned for the first time. */
      files: Omit<ScannedFile, "firstScan">[];
      /** Library folders read whole, by path, each with the files found under it. */
      folders: Map<string, string[]>;
      /** Every folder whose entries were read and confirmed to be where they were reached. */
      read: Set<string>;
      /**
       * Every name found in those folders but not listed as a file: folders, and entries skipped
       * (hidden, unreadable, links, a file with other names).
       */
      unlisted: Set<string>;
    }
  | { kind: "too_large" }
  /** This system cannot tell where an open folder is, so folders cannot be read confined. */
  | { kind: "unavailable" };

/** The key versions are sealed with, derived from the server's secret, by secret. */
const versionKeys = new Map<string, Uint8Array>();
function versionKey(secret: string) {
  let key = versionKeys.get(secret);
  if (key === undefined) {
    key = new Uint8Array(
      hkdfSync(
        "sha256",
        secret,
        new Uint8Array(0),
        "nimbus/library-version/v1",
        32,
      ),
    );
    versionKeys.set(secret, key);
  }
  return key;
}

/**
 * An opaque revision of the file at drive path `relative`, from that path and the file's size,
 * modification and change times. The path is part of it because an id can move to a file at
 * another path (see CatalogIdentity), and moving a folder leaves its files' times unchanged:
 * what was checked or cached for one path never stands for another. Keyed with the server's
 * secret, so it stays stable across restarts yet cannot confirm a guess at the folders above a
 * library folder, which no device is shown.
 */
const versionOf = (
  secret: string,
  relative: string,
  stats: { size: number; mtimeMs: number; ctimeMs: number },
) =>
  `v1_${createHmac("sha256", versionKey(secret))
    .update(`${relative}\0${FileVersion.of(stats)}`)
    .digest("base64url")
    .slice(0, 22)}`;

/**
 * The file a request opened for an item: its path, and the versions that name it, the
 * catalog's at the time and the opened file's own (the catalog may not have seen an edit yet).
 */
export type OpenedSource = { path: string; versions: readonly string[] };

const sourceOf = (
  secret: string,
  item: LibraryItem,
  stats: { size: number; mtimeMs: number; ctimeMs: number },
): OpenedSource => ({
  path: item.path,
  versions: [item.version, versionOf(secret, item.path, stats)],
});

/** Whether catalog row `item` still names `source`, rather than a file its id moved to since. */
const names = (item: LibraryItem, source: OpenedSource) =>
  item.path === source.path && source.versions.includes(item.version);

/** `folders` without any that lie inside another, so overlapping folders list a file once. */
const outermost = (folders: readonly string[]) =>
  folders.filter(
    (folder) =>
      !folders.some((other) => other !== folder && isWithinPath(other, folder)),
  );

/** Paths already reported unreadable, so each is logged once per process. */
const reported = new Set<string>();

/** Report that `relative` could not be read and was skipped, once per path and cause. */
function skipped(relative: string, error: unknown) {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "unknown";
  const key = `${code}\0${relative}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(
    `Nimbus skipped "${relative}" in a library because it cannot be read (${code}). The rest of the library is listed. Check the permissions of that file or folder on the server.`,
  );
}

/**
 * The folder at drive path `relative`, opened without following a symbolic link and checked to
 * be that very folder: a folder on the way swapped for a link since it was listed would make
 * the descriptor land elsewhere. Its entries are then read through the descriptor (on Linux
 * `/proc/self/fd`), never by name again. Null when it is gone, not a folder, or elsewhere.
 */
function openFolder(root: string, relative: string) {
  const absolute = path.join(root, relative);
  let fd: number;
  try {
    fd = openSync(
      absolute,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (
      !isFsError(error, "ENOENT") &&
      !isFsError(error, "ENOTDIR") &&
      !isFsError(error, "ELOOP")
    )
      skipped(relative, error);
    return null;
  }
  const there = () => {
    const stats = fstatSync(fd);
    return (
      stats.isDirectory() && DescriptorPath.opened(fd, stats, root, relative)
    );
  };
  try {
    if (there())
      return {
        listing: DescriptorPath.of(fd),
        /** Whether the folder is still where it was reached, as after reading it. */
        stillThere: () => {
          try {
            return there();
          } catch {
            return false;
          }
        },
        close: () => closeSync(fd),
      };
  } catch (error) {
    closeSync(fd);
    if (!isFsError(error, "ENOENT")) skipped(relative, error);
    return null;
  }
  closeSync(fd);
  return null;
}

/**
 * The regular files under `folders` (in the owner's order), recursively, each folder read
 * through a verified descriptor (see `openFolder`). A folder that is missing, not a folder, or
 * reached through a symbolic link contributes nothing. Symbolic links and hidden files and
 * folders, Nimbus's own `.nimbus` among them, are skipped.
 * Folders deeper than `MAX_DEPTH` below a library folder are not read. Stops once more than
 * `cap` files are found.
 */
type ScanHooks = {
  /** Runs before each folder is opened, to change the disk under a scan. */
  beforeOpen: (relative: string) => Promise<void>;
  /** Runs once a folder is open and checked, before it is read. */
  afterOpen: (relative: string) => Promise<void>;
};
const noHooks: ScanHooks = {
  beforeOpen: async () => undefined,
  afterOpen: async () => undefined,
};
let scanHooks: ScanHooks = noHooks;

async function scan(
  folders: readonly string[],
  {
    secret,
    cap = MAX_LIBRARY_ITEMS,
    beforeOpen = scanHooks.beforeOpen,
    afterOpen = scanHooks.afterOpen,
  }: {
    /** The server's secret, which versions are keyed with. */
    secret: string;
    cap?: number;
    /** Tests only: runs before each folder is opened, to change the disk under the scan. */
    beforeOpen?: (relative: string) => Promise<void>;
    afterOpen?: (relative: string) => Promise<void>;
  },
): Promise<CatalogScan> {
  // Reading by path again could follow a folder swapped meanwhile: refuse rather than guess.
  if (!DescriptorPath.available) return { kind: "unavailable" };
  const root = getDataRoot();
  /** Upload staging's names, read once a file with several names is found. */
  let staged: StagedNames | undefined;
  const files: Omit<ScannedFile, "firstScan">[] = [];
  const found = new Map<string, string[]>();
  const read = new Set<string>();
  const unlisted = new Set<string>();
  for (const folder of outermost(folders)) {
    try {
      await resolveSafePath(folder);
    } catch (error) {
      if (!isPathError(error)) skipped(folder, error);
      continue;
    }
    const into: string[] = [];
    const pending: [string, number][] = [[folder, 0]];
    let exists = false;
    while (pending.length) {
      const next = pending.pop();
      if (next === undefined) break;
      const [relative, depth] = next;
      await beforeOpen(relative);
      const opened = openFolder(root, relative);
      if (!opened) continue;
      try {
        await afterOpen(relative);
        let entries;
        try {
          entries = await readdir(opened.listing, { withFileTypes: true });
        } catch (error) {
          if (!isFsError(error, "ENOENT")) skipped(relative, error);
          continue;
        }
        const children: [string, number][] = [];
        const listed: Omit<ScannedFile, "firstScan">[] = [];
        const here: string[] = [];
        const candidates: { name: string; child: string }[] = [];
        for (const entry of entries) {
          const child = `${relative}/${entry.name}`;
          here.push(child);
          if (entry.name.startsWith(".")) continue;
          // A name the listing would refuse (see LibraryAccess.reaches) is never counted.
          if (!LibraryAccess.canonical(child)) continue;
          if (entry.isDirectory()) {
            if (depth < MAX_DEPTH) children.push([child, depth + 1]);
            continue;
          }
          if (entry.isFile()) candidates.push({ name: entry.name, child });
        }
        // A folder past the cap is read no further than the batch that passes it.
        for (
          let start = 0;
          start < candidates.length && files.length + listed.length <= cap;
          start += statBatch
        ) {
          const batch = await Promise.all(
            candidates
              .slice(start, start + statBatch)
              .map(async ({ name, child }) => {
                try {
                  const stats = await lstat(path.join(opened.listing, name));
                  return { child, stats };
                } catch (error) {
                  if (!isFsError(error, "ENOENT")) skipped(child, error);
                  return null;
                }
              }),
          );
          for (const candidate of batch) {
            if (!candidate?.stats.isFile()) continue;
            const { child, stats } = candidate;
            if (stats.nlink > 1) {
              staged ??= await HardLinks.staged(root);
              if (!HardLinks.offered(stats, staged)) continue;
            }
            listed.push({
              path: child,
              version: versionOf(secret, child, stats),
              sizeBytes: stats.size,
              modifiedAt: Math.floor(stats.mtimeMs),
            });
          }
        }
        // A folder moved elsewhere while it was read listed someone else's entries.
        if (!opened.stillThere()) continue;
        read.add(relative);
        const kept = new Set(listed.map((entry) => entry.path));
        for (const name of here) if (!kept.has(name)) unlisted.add(name);
        if (relative === folder) exists = true;
        pending.push(...children);
        for (const entry of listed) {
          files.push(entry);
          into.push(entry.path);
          if (files.length > cap) return { kind: "too_large" };
        }
      } finally {
        opened.close();
      }
    }
    if (exists) found.set(folder, into);
  }
  return { kind: "ok", files, folders: found, read, unlisted };
}

/** Library `libraryId`'s live rows, as they stand. */
const liveRows = (ctx: Pick<LibraryContext, "db">, libraryId: string) =>
  ctx.db
    .select()
    .from(libraryItems)
    .where(
      and(
        eq(libraryItems.libraryId, libraryId),
        isNull(libraryItems.missingSince),
      ),
    )
    .all();

const live = (row: { missingSince: number | null }) =>
  row.missingSince === null;

/**
 * Whether the file a row had at `relative` is known to be gone by this scan: the nearest folder
 * on its path that was read in full has no unlisted entry by the name that leads to it. Such an
 * entry is the file itself, skipped, or a folder that was not read (skipped, replaced while it
 * was read, too deep): either way the file may still be there.
 */
function gone(scanned: Extract<CatalogScan, { kind: "ok" }>, relative: string) {
  for (
    let name = relative, folder = path.posix.dirname(relative);
    folder !== name;
    name = folder, folder = path.posix.dirname(folder)
  )
    if (scanned.read.has(folder)) return !scanned.unlisted.has(name);
  return false;
}

/**
 * Bring library `libraryId`'s catalog in line with a scan, in one transaction (see
 * CatalogIdentity), mark the folders the scan found as scanned, and prune old tombstones.
 * Writes nothing when nothing changed. Returns the live items.
 */
function reconcile(
  ctx: Pick<LibraryContext, "db" | "now">,
  libraryId: string,
  scanned: Extract<CatalogScan, { kind: "ok" }>,
): LibraryItem[] {
  const now = ctx.now();
  const unscanned = new Set(
    ctx.db
      .select({ path: libraryFolders.path })
      .from(libraryFolders)
      .where(
        and(
          eq(libraryFolders.libraryId, libraryId),
          isNull(libraryFolders.scannedAt),
        ),
      )
      .all()
      .map((folder) => folder.path),
  );
  const firstScan = new Set(
    [...scanned.folders]
      .filter(([folder]) => unscanned.has(folder))
      .flatMap(([, files]) => files),
  );
  const all = ctx.db
    .select()
    .from(libraryItems)
    .where(eq(libraryItems.libraryId, libraryId))
    .all();
  // Expired tombstones go before anything is matched, so none is ever taken back.
  const expired = all
    .filter(
      (row) =>
        row.missingSince !== null &&
        row.missingSince < now - TOMBSTONE_RETENTION_MS,
    )
    .map((row) => row.id);
  const rows = all.filter((row) => !expired.includes(row.id));
  const plan = CatalogIdentity.plan(
    libraryId,
    rows,
    scanned.files.map((file) => ({
      ...file,
      firstScan: firstScan.has(file.path),
    })),
    // Only a row whose file is known gone may pass to another file.
    (row) => gone(scanned, row),
    now,
  );
  // The count limit covers every tombstone after this pass, the newest kept first.
  const revived = new Set([
    ...plan.updates
      .filter((update) => update.set.missingSince === null)
      .map((update) => update.id),
    ...plan.moves.map((move) => move.id),
  ]);
  const tombstones = [
    ...plan.tombstones,
    ...rows
      .filter((row) => !live(row) && !revived.has(row.id))
      .sort((a, b) => (b.missingSince ?? 0) - (a.missingSince ?? 0))
      .map((row) => row.id),
  ];
  const overflow = new Set(tombstones.slice(MAX_TOMBSTONES));
  const pruned = [...expired, ...overflow];
  const vanished = plan.tombstones.length;
  plan.tombstones = plan.tombstones.filter((id) => !overflow.has(id));
  const scannedFolders = [...scanned.folders.keys()].filter((folder) =>
    unscanned.has(folder),
  );
  const changed =
    plan.inserts.length + plan.updates.length + plan.moves.length + vanished >
    0;
  // Synchronous, so the transaction commits exactly these statements.
  const committed = ctx.db.transaction((tx) => {
    // Deleted while it was being scanned: its catalog went with it.
    if (
      !tx
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId))
        .get()
    )
      return false;
    const removed = pruned;
    for (let start = 0; start < removed.length; start += 500)
      tx.delete(libraryItems)
        .where(inArray(libraryItems.id, removed.slice(start, start + 500)))
        .run();
    for (let start = 0; start < plan.tombstones.length; start += 500)
      tx.update(libraryItems)
        .set({ missingSince: now })
        .where(
          inArray(libraryItems.id, plan.tombstones.slice(start, start + 500)),
        )
        .run();
    // Moves in a few statements, each row's new path and version chosen by its id.
    for (let start = 0; start < plan.moves.length; start += 200) {
      const chunk = plan.moves.slice(start, start + 200);
      const byId = (value: (move: CatalogMove) => string): SQL =>
        sql`CASE ${libraryItems.id} ${sql.join(
          chunk.map((move) => sql`WHEN ${move.id} THEN ${value(move)}`),
          sql` `,
        )} END`;
      tx.update(libraryItems)
        .set({
          path: byId((move) => move.path),
          version: byId((move) => move.version),
          missingSince: null,
        })
        .where(
          inArray(
            libraryItems.id,
            chunk.map((move) => move.id),
          ),
        )
        .run();
    }
    for (const update of plan.updates)
      tx.update(libraryItems)
        .set(update.set)
        .where(eq(libraryItems.id, update.id))
        .run();
    for (let start = 0; start < plan.inserts.length; start += 500)
      tx.insert(libraryItems)
        .values(plan.inserts.slice(start, start + 500))
        .run();
    if (scannedFolders.length)
      tx.update(libraryFolders)
        .set({ scannedAt: now })
        .where(
          and(
            eq(libraryFolders.libraryId, libraryId),
            inArray(libraryFolders.path, scannedFolders),
          ),
        )
        .run();
    if (changed)
      tx.update(libraries)
        .set({ catalogChangedAt: now })
        .where(eq(libraries.id, libraryId))
        .run();
    return true;
  });
  if (!committed) return [];
  return liveRows(ctx, libraryId);
}

type CatalogContext = Pick<LibraryContext, "db" | "now" | "drive" | "secret">;

// A scan is shared only for the same ordered folders. Changes during a pass mark it dirty
// and a different scope at completion discards it before the synchronous transaction.
const catalog = makeCatalog();
let settleTimer: ReturnType<typeof setTimeout> | null = null;

function stopUpdates() {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
}

const catalogLayer = (ctx: CatalogContext) =>
  Layer.succeed(CatalogStore, {
    now: ctx.now,
    interval: reconcileIntervalMs,
    all: () =>
      check("list library ids", () =>
        ctx.db.select({ id: libraries.id }).from(libraries).all(),
      ),
    target: (id) => LibraryAccess.target(ctx, id),
    scan: (folders) =>
      io("scan library folders", () => scan(folders, { secret: ctx.secret })),
    current: (id) => check("read library items", () => liveRows(ctx, id)),
    reconcile: (id, scanned) =>
      check("commit library catalog", () => reconcile(ctx, id, scanned)),
  });

const readItems = (ctx: CatalogContext, id: string, target: CatalogTarget) =>
  catalog.items(id, target).pipe(Effect.provide(catalogLayer(ctx)));
const refresh = (ctx: CatalogContext, id: string) =>
  catalog.refreshLibrary(id).pipe(Effect.provide(catalogLayer(ctx)));

function invalidate(changed: string) {
  const relative = path
    .relative(getDataRoot(), path.resolve(getDataRoot(), changed))
    .split(path.sep)
    .join("/");
  if (relative === ".." || relative.startsWith("../")) return false;
  const touches = (key: string) =>
    key
      .split("\0")
      .some(
        (folder) =>
          isWithinPath(folder, relative) || isWithinPath(relative, folder),
      );

  return catalog.invalidate(touches);
}

const dirty = (ctx: CatalogContext) =>
  catalog.reconcileDirty().pipe(Effect.provide(catalogLayer(ctx)));
const all = (ctx: CatalogContext) =>
  catalog.reconcileAll().pipe(Effect.provide(catalogLayer(ctx)));

export const LibraryCatalog = {
  invalidate,
  dirty,
  all,
  settleMs,
  scan,
  reconcile: async (
    ctx: Pick<LibraryContext, "db" | "now">,
    id: string,
    scanned: Extract<CatalogScan, { kind: "ok" }>,
  ) => reconcile(ctx, id, scanned),
  versionOf,
  sourceOf,
  names,
  readItems,
  refresh,
  items: (ctx: CatalogContext, id: string, target: CatalogTarget) =>
    runLibrary(readItems(ctx, id, target)),

  /**
   * A file or folder at `changed` (absolute, or relative to the data root) changed: libraries
   * whose folders hold it, or lie inside it, are reconciled shortly.
   */
  noteChange(
    ctx: Pick<LibraryContext, "db" | "now" | "drive" | "secret">,
    changed: string,
  ) {
    if (!invalidate(changed) || settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      void EventLoopStalls.track("library catalog update", () =>
        LibraryCatalog.reconcileDirty(ctx),
      ).catch((error: unknown) =>
        console.error(
          `Nimbus could not update a library catalog: ${error instanceof Error ? error.name : typeof error}. Paired devices see the change at their next library request.`,
        ),
      );
    }, settleMs);
    settleTimer.unref?.();
  },

  refreshLibrary: (ctx: CatalogContext, id: string) =>
    runLibrary(refresh(ctx, id)),
  forget(id: string) {
    catalog.forget(id);
  },
  reconcileDirty: (ctx: CatalogContext) => runLibrary(dirty(ctx)),
  reconcileAll: (ctx: CatalogContext) => runLibrary(all(ctx)),
  whenIdle: () => runLibrary(catalog.whenIdle()),

  /** Tests only: run `hooks` in every scan until the returned function restores the defaults. */
  useScanHooksForTest(hooks: Partial<ScanHooks>) {
    const previous = scanHooks;
    scanHooks = { ...noHooks, ...hooks };
    return () => {
      scanHooks = previous;
    };
  },

  /** Forget every cached scan, as a restart would. */
  resetForTest() {
    catalog.reset();
    stopUpdates();
  },
} as const;
