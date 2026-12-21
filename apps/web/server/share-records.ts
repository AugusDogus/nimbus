import { and, eq, inArray, notExists } from "drizzle-orm";
import { z } from "zod";
import {
  shareModeSchema,
  type LinkRemoval,
  type Share,
  type ShareRef,
} from "@nimbus/api/drive-store";
import { LinkTargets } from "@nimbus/api/link-targets";
import type { Database } from "./db";
import type { Transaction } from "./db/group-commit";
import { atOrUnder, relocated } from "./db/path-prefix";
import { shares, shareTargets } from "./db/schema";

type ShareRow = typeof shares.$inferSelect;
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

/** `rows` as links, with their targets. Every link has one: it goes with its last. */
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
 * What trashing an item took from links, kept on its trash record only to undo a trash that never
 * moved the item: the targets removed, and the links deleted with their last. Earlier releases
 * kept a trashed item's links here whole, one path on each and no targets; restoring an item
 * discards them.
 */
const undoSchema = z.object({
  shares: z
    .array(
      z.object({
        id: z.string(),
        token: z.string(),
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
});
type Undo = z.infer<typeof undoSchema>;

/**
 * Public link records, one row per link and one per target, kept by the drive store. Targets
 * follow their item through rename and move, and are removed for good when it goes to trash; a
 * link goes with its last target, so none is ever left without one. Functions taking a
 * transaction join the caller's.
 */
export const ShareRecords = {
  undoSchema,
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
  /** Every target row the link `id` stores, in path order, nested ones too. */
  members: (reader: Reader, id: string): string[] =>
    reader
      .select({ path: shareTargets.path })
      .from(shareTargets)
      .where(eq(shareTargets.shareId, id))
      .orderBy(shareTargets.path)
      .all()
      .map((row) => row.path),
  /** The link `id`, held whatever it stores now. */
  held(
    reader: Reader,
    id: string,
  ): { kind: "held"; share: Share } | { kind: "gone" } {
    const share = ShareRecords.byId(reader, id);
    return share ? { kind: "held", share } : { kind: "gone" };
  },
  /**
   * How `link`, as checked, stands now that access is at `epoch`: held while it is made by the
   * same account, stores exactly the same members and access has not moved.
   */
  holds(
    reader: Reader,
    link: ShareRef,
    epoch: number,
  ): { kind: "held"; share: Share } | { kind: "gone" } | { kind: "changed" } {
    const found = ShareRecords.byId(reader, link.id);
    if (!found || found.createdBy !== link.createdBy) return { kind: "gone" };
    const members = ShareRecords.members(reader, link.id);
    return epoch === link.accessEpoch &&
      members.length === link.members.length &&
      members.every((path, index) => path === link.members[index])
      ? { kind: "held", share: found }
      : { kind: "changed" };
  },
  /**
   * Remove `paths`, targets of the link `id`, from it, and the link when it has no target left.
   * Null when none of them was a target.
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
  /** Every path a link opens. */
  paths: (reader: Reader): string[] =>
    reader
      .selectDistinct({ path: shareTargets.path })
      .from(shareTargets)
      .all()
      .map((row) => row.path),
  /** Whether any link has a target at or under `path`: one index range scan. */
  anyUnder: (reader: Reader, path: string): boolean =>
    reader
      .select({ shareId: shareTargets.shareId })
      .from(shareTargets)
      .where(atOrUnder(shareTargets.path, path))
      .limit(1)
      .all().length > 0,
  /**
   * Remove the targets at or under `path`, and the links left with none: each link changed, as it
   * was before, and what `undo` needs to put them back.
   */
  removeFrom(
    tx: Transaction,
    path: string,
  ): { removals: LinkRemoval[]; undo: Undo } {
    const targets = tx
      .select()
      .from(shareTargets)
      .where(atOrUnder(shareTargets.path, path))
      .all();
    if (targets.length === 0)
      return { removals: [], undo: { shares: [], shareTargets: [] } };
    const ids = [...new Set(targets.map((row) => row.shareId))];
    const before: Share[] = [];
    for (let start = 0; start < ids.length; start += batch)
      before.push(
        ...withTargets(
          tx,
          tx
            .select()
            .from(shares)
            .where(inArray(shares.id, ids.slice(start, start + batch)))
            .all(),
        ),
      );
    const { shares: emptied } = removeUnder(tx, path);
    const deleted = new Set(emptied.map((row) => row.id));
    return {
      removals: before.map((share) => ({
        kind: deleted.has(share.id) ? "deleted" : "detached",
        share,
        removed: targets
          .filter((row) => row.shareId === share.id)
          .map((row) => row.path)
          .sort(),
      })),
      undo: { shares: emptied, shareTargets: targets },
    };
  },
  /**
   * Put back what `removeFrom` took, for a trash that never moved its item: the links of accounts
   * still here, then each target whose link is live. The tokens of links put back.
   */
  undo(
    tx: Transaction,
    taken: Undo,
    liveUserIds: ReadonlySet<string>,
  ): string[] {
    const restored = taken.shares.filter((row) =>
      liveUserIds.has(row.createdBy),
    );
    for (const row of restored)
      tx.insert(shares).values(row).onConflictDoNothing().run();
    const ids = [...new Set(taken.shareTargets.map((row) => row.shareId))];
    const live = new Set<string>();
    for (let start = 0; start < ids.length; start += batch)
      for (const row of tx
        .select({ id: shares.id })
        .from(shares)
        .where(inArray(shares.id, ids.slice(start, start + batch)))
        .all())
        live.add(row.id);
    for (const row of taken.shareTargets)
      if (live.has(row.shareId))
        tx.insert(shareTargets).values(row).onConflictDoNothing().run();
    return restored.map((row) => row.token);
  },
  /** Delete what is at or under the vacant `path`, left by content removed outside Nimbus. */
  claim(tx: Transaction, path: string) {
    removeUnder(tx, path);
  },
  /** Rewrite the targets at or under `from` to the same place under `to`. */
  relocate(tx: Transaction, from: string, to: string) {
    tx.update(shareTargets)
      .set({ path: relocated(shareTargets.path, from, to) })
      .where(atOrUnder(shareTargets.path, from))
      .run();
  },
} as const;
