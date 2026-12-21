import { and, eq, inArray, notExists } from "drizzle-orm";
import { z } from "zod";
import {
  shareModeSchema,
  type Share,
  type ShareRef,
} from "@nimbus/api/drive-store";
import { LinkTargets } from "@nimbus/api/link-targets";
import type { Database } from "./db";
import type { Transaction } from "./db/group-commit";
import { atOrUnder, relocated } from "./db/path-prefix";
import { shares, shareTargets } from "./db/schema";

type ShareRow = typeof shares.$inferSelect;
type TargetRow = typeof shareTargets.$inferSelect;
/** Reads run in a transaction or on the database itself. */
type Reader = Pick<Database, "select" | "selectDistinct">;

/** Ids per query, well below SQLite's bound-parameter limit. */
const batch = 500;

function targetsOf(reader: Reader, ids: readonly string[]) {
  const found = new Map<string, string[]>();
  for (let start = 0; start < ids.length; start += batch)
    for (const row of reader
      .select()
      .from(shareTargets)
      .where(inArray(shareTargets.shareId, ids.slice(start, start + batch)))
      .all())
      found.set(row.shareId, [...(found.get(row.shareId) ?? []), row.path]);
  return found;
}

/**
 * `rows` as links, with their targets. A row without targets is never left by the store's own
 * writes; one found anyway opens nothing, so it is left out like a missing link.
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

/** Delete the links among `ids` with no target left, returning their rows. */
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
 * Links detached with a trashed item: the targets under it, and the links left with no other
 * target, whole. Rows written before links had several targets carry their one path on the link
 * and no targets.
 */
const detachedSchema = {
  shares: z.array(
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
  ),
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
 * follow their item by the rules grants do: rewritten on rename and move, detached with the trash
 * record and restored with it, dropped on permanent deletion. A link goes with its last target.
 * Functions taking a transaction join the caller's.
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
      .all()
      .map((row) => row.path),
  /** Delete and return what is at or under `path`, for its trash record. */
  detach(tx: Transaction, path: string): Detached {
    const removed = removeUnder(tx, path);
    return { shares: removed.shares, shareTargets: removed.targets };
  },
  /** Delete what is at or under the vacant `path`, left by content removed outside Nimbus. */
  claim(tx: Transaction, path: string) {
    removeUnder(tx, path);
  },
  /**
   * Reinsert what `detach` took: the links of accounts still here, then each target whose link
   * is live now, restored or never detached.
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
