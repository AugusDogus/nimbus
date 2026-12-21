import { and, eq, gte, inArray, lt, notExists, or } from "drizzle-orm";
import { z } from "zod";
import {
  shareModeSchema,
  type Share,
  type ShareRef,
} from "@nimbus/api/drive-store";
import { FileVersions } from "@nimbus/api/file-versions";
import { LinkTargets } from "@nimbus/api/link-targets";
import type { Database } from "./db";
import type { Transaction } from "./db/group-commit";
import { atOrUnder, relocated } from "./db/path-prefix";
import { shares, shareTargets, trash } from "./db/schema";

type ShareRow = typeof shares.$inferSelect;
type TargetRow = typeof shareTargets.$inferSelect;
/** Reads run in a transaction or on the database itself. */
type Reader = Pick<Database, "select" | "selectDistinct">;

/** Ids per query, well below SQLite's bound-parameter limit. */
const batch = 500;

/**
 * Where targets in trash are kept: under their item's trash location, like its history, so they
 * never match a live path and return when it is restored.
 */
const inTrash = FileVersions.trashLocation("");
const isLive = (path: string) => !path.startsWith(inTrash);
/** Every descendant of ".nimbus/trash" sorts in [".nimbus/trash/", ".nimbus/trash0"). */
const trashedTargets = and(
  gte(shareTargets.path, inTrash),
  lt(shareTargets.path, `${inTrash.slice(0, -1)}0`),
);
const liveTargets = or(
  lt(shareTargets.path, inTrash),
  gte(shareTargets.path, `${inTrash.slice(0, -1)}0`),
);

function targetsOf(reader: Reader, ids: readonly string[]) {
  const found = new Map<string, string[]>();
  for (let start = 0; start < ids.length; start += batch)
    for (const row of reader
      .select()
      .from(shareTargets)
      .where(inArray(shareTargets.shareId, ids.slice(start, start + batch)))
      .all())
      if (isLive(row.path))
        found.set(row.shareId, [...(found.get(row.shareId) ?? []), row.path]);
  return found;
}

/**
 * `rows` as links, with their live targets. A link whose items are all in trash opens nothing
 * until one is restored, so it is left out like a missing link.
 */
function withTargets(reader: Reader, rows: readonly ShareRow[]): Share[] {
  const found = targetsOf(
    reader,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const targets = LinkTargets.fromStored(found.get(row.id) ?? []);
    return targets ? [{ ...row, targets }] : [];
  });
}

/** Delete the links among `ids` with no target left, live or in trash, returning their rows. */
function dropEmptied(tx: Transaction, ids: readonly string[]): ShareRow[] {
  if (ids.length === 0) return [];
  const emptied = tx
    .select()
    .from(shares)
    .where(
      and(
        inArray(shares.id, [...ids]),
        notExists(
          tx
            .select()
            .from(shareTargets)
            .where(eq(shareTargets.shareId, shares.id)),
        ),
      ),
    )
    .all();
  if (emptied.length)
    tx.delete(shares)
      .where(
        inArray(
          shares.id,
          emptied.map((row) => row.id),
        ),
      )
      .run();
  return emptied;
}

/** Delete and return the targets at or under `path`, and the links left with none. */
function removeUnder(tx: Transaction, path: string) {
  const targets = tx
    .select()
    .from(shareTargets)
    .where(atOrUnder(shareTargets.path, path))
    .all();
  if (targets.length === 0) return { shares: [], targets };
  tx.delete(shareTargets).where(atOrUnder(shareTargets.path, path)).run();
  return {
    shares: dropEmptied(tx, [...new Set(targets.map((row) => row.shareId))]),
    targets,
  };
}

/**
 * Links detached with a trashed item by earlier releases, which kept them on its trash record: the
 * targets under it, and the links left with no other target, whole. Rows written before links had
 * several targets carry their one path on the link and no targets. Targets trashed now stay in
 * their link, under the item's trash location.
 */
const detachedSchema = {
  shares: z
    .array(
      z.object({
        id: z.string(),
        token: z.string(),
        path: z.string().optional(),
        createdBy: z.string(),
        createdAt: z.number(),
        expiresAt: z.number().nullable(),
        passwordHash: z.string().nullable(),
        downloadCount: z.number(),
        maxDownloads: z.number().nullable(),
        mode: shareModeSchema,
      }),
    )
    .default([]),
  shareTargets: z
    .array(z.object({ shareId: z.string(), path: z.string() }))
    .default([]),
};
type Detached = {
  shares: z.infer<(typeof detachedSchema)["shares"]>;
  shareTargets: TargetRow[];
};

/**
 * Public link records, one row per link and one per target, kept by the drive store. Targets
 * follow their item: rewritten on rename and move, kept under its trash location while it is in
 * trash and returned when it is restored, dropped on permanent deletion. A link goes with its last
 * target, live or in trash, and opens nothing while all of them are in trash. Functions taking a
 * transaction join the caller's.
 */
export const ShareRecords = {
  detachedSchema,
  create(tx: Transaction, { targets, ...share }: Share) {
    tx.insert(shares).values(share).run();
    tx.insert(shareTargets)
      .values(targets.map((path) => ({ shareId: share.id, path })))
      .run();
  },
  byToken: (reader: Reader, token: string): Share | null =>
    withTargets(
      reader,
      reader.select().from(shares).where(eq(shares.token, token)).all(),
    )[0] ?? null,
  byId: (reader: Reader, id: string): Share | null =>
    withTargets(
      reader,
      reader.select().from(shares).where(eq(shares.id, id)).all(),
    )[0] ?? null,
  byCreator: (reader: Reader, userId: string): Share[] =>
    withTargets(
      reader,
      reader.select().from(shares).where(eq(shares.createdBy, userId)).all(),
    ),
  /** The link `link` names, if it is still made by the same account and has the same targets. */
  matching(tx: Transaction, link: ShareRef): Share | null {
    const found = ShareRecords.byId(tx, link.id);
    return found &&
      found.createdBy === link.createdBy &&
      LinkTargets.same(found.targets, link.targets)
      ? found
      : null;
  },
  /**
   * Remove `paths`, live targets of the link `id`, from it, and the link when it has no target
   * left, live or in trash. Null when none of them was a target.
   */
  detachTargets(
    tx: Transaction,
    id: string,
    paths: readonly string[],
  ): "detached" | "deleted" | null {
    if (paths.length === 0) return null;
    const removed = tx
      .delete(shareTargets)
      .where(
        and(
          eq(shareTargets.shareId, id),
          inArray(shareTargets.path, [...paths]),
        ),
      )
      .returning()
      .all();
    if (removed.length === 0) return null;
    return dropEmptied(tx, [id]).length > 0 ? "deleted" : "detached";
  },
  /** Links with a target exactly at one of `paths`, with all their targets. */
  at(reader: Reader, paths: readonly string[]): Share[] {
    const ids = new Set<string>();
    for (let start = 0; start < paths.length; start += batch)
      for (const row of reader
        .select({ shareId: shareTargets.shareId })
        .from(shareTargets)
        .where(inArray(shareTargets.path, paths.slice(start, start + batch)))
        .all())
        ids.add(row.shareId);
    const list = [...ids];
    const rows: ShareRow[] = [];
    for (let start = 0; start < list.length; start += batch)
      rows.push(
        ...reader
          .select()
          .from(shares)
          .where(inArray(shares.id, list.slice(start, start + batch)))
          .all(),
      );
    return withTargets(reader, rows);
  },
  /** Every path a live link opens. */
  paths: (reader: Reader): string[] =>
    reader
      .selectDistinct({ path: shareTargets.path })
      .from(shareTargets)
      .where(liveTargets)
      .all()
      .map((row) => row.path),
  /**
   * The targets of each of the links `ids` that are in trash, where each was when trashed, in
   * path order. Links with none are absent.
   */
  trashed(reader: Reader, ids: readonly string[]): Map<string, string[]> {
    const rows: { shareId: string; trashId: string; rest: string }[] = [];
    for (let start = 0; start < ids.length; start += batch)
      for (const row of reader
        .select()
        .from(shareTargets)
        .where(
          and(
            inArray(shareTargets.shareId, ids.slice(start, start + batch)),
            trashedTargets,
          ),
        )
        .all()) {
        const [trashId = "", ...rest] = row.path
          .slice(inTrash.length)
          .split("/");
        rows.push({ shareId: row.shareId, trashId, rest: rest.join("/") });
      }
    const items = new Map<string, string>();
    const trashIds = [...new Set(rows.map((row) => row.trashId))];
    for (let start = 0; start < trashIds.length; start += batch)
      for (const item of reader
        .select({ id: trash.id, path: trash.path })
        .from(trash)
        .where(inArray(trash.id, trashIds.slice(start, start + batch)))
        .all())
        items.set(item.id, item.path);
    const found = new Map<string, string[]>();
    for (const row of rows) {
      const item = items.get(row.trashId);
      if (item === undefined) continue;
      found.set(row.shareId, [
        ...(found.get(row.shareId) ?? []),
        [item, row.rest].filter(Boolean).join("/"),
      ]);
    }
    for (const paths of found.values()) paths.sort();
    return found;
  },
  /** Keep the targets at or under `path` under the trash location of `trashId`, its item's. */
  trash(tx: Transaction, path: string, trashId: string) {
    ShareRecords.relocate(tx, path, FileVersions.trashLocation(trashId));
  },
  /** Return the targets kept with `trashId` to `path`, where its item is restored. */
  restore(tx: Transaction, trashId: string, path: string) {
    ShareRecords.relocate(tx, FileVersions.trashLocation(trashId), path);
  },
  /** Drop the targets kept with `trashId`, its item deleted for good, and links left with none. */
  purge(tx: Transaction, trashId: string) {
    removeUnder(tx, FileVersions.trashLocation(trashId));
  },
  /** Delete what is at or under the vacant `path`, left by content removed outside Nimbus. */
  claim(tx: Transaction, path: string) {
    removeUnder(tx, path);
  },
  /**
   * Reinsert what an earlier release detached onto a trash record: the links of accounts still
   * here, then each target whose link is live now, restored or never detached.
   */
  reattach(
    tx: Transaction,
    detached: Detached,
    liveUserIds: ReadonlySet<string>,
  ) {
    const restored = detached.shares.filter((row) =>
      liveUserIds.has(row.createdBy),
    );
    for (const { path: _legacy, ...row } of restored)
      tx.insert(shares).values(row).run();
    const targets = [
      ...detached.shareTargets,
      ...detached.shares.flatMap((row) =>
        row.path === undefined ? [] : [{ shareId: row.id, path: row.path }],
      ),
    ];
    const ids = [...new Set(targets.map((row) => row.shareId))];
    const live = new Set<string>();
    for (let start = 0; start < ids.length; start += batch)
      for (const row of tx
        .select({ id: shares.id })
        .from(shares)
        .where(inArray(shares.id, ids.slice(start, start + batch)))
        .all())
        live.add(row.id);
    for (const row of targets)
      if (live.has(row.shareId))
        tx.insert(shareTargets).values(row).onConflictDoNothing().run();
  },
  /** Rewrite the targets at or under `from` to the same place under `to`. */
  relocate(tx: Transaction, from: string, to: string) {
    tx.update(shareTargets)
      .set({ path: relocated(shareTargets.path, from, to) })
      .where(atOrUnder(shareTargets.path, from))
      .run();
  },
} as const;
