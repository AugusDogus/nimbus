import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  permissionSchema,
  type DriveStore,
  type Grant,
  type PendingChange,
  type Share,
  type ShareWrite,
} from "@nimbus/api/drive-store";
import { FileVersions } from "@nimbus/api/file-versions";
import { ServerRun } from "@nimbus/api/server-run";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Database } from "./db";
import { InstallationLock } from "./installation-lock";
import { getConfigRoot } from "./storage-paths";
import { GroupCommit } from "./db/group-commit";
import {
  createFileRequestStore,
  FileRequestRecords,
} from "./file-request-store";
import { createFileVersionStore } from "./file-version-store";
import { FileActivityStore } from "./file-activity-store";
import { notifyContentMove } from "./content-index-bridge";
import { atOrUnder, relocated } from "./db/path-prefix";
import { ShareRecords } from "./share-records";
import {
  appPasswords,
  bookmarks,
  davProperties,
  fileIdentities,
  fileRequests,
  fileVersions,
  grants,
  groupMembers,
  groups,
  homeContainers,
  homes,
  pendingChanges,
  revokedShares,
  undoneReceipts,
  serverSettings,
  shares,
  trash,
  libraryFolders,
  libraryItems,
  user,
} from "./db/schema";

const toGrant = (row: typeof grants.$inferSelect): Grant => ({
  id: row.id,
  path: row.path,
  permission: row.permission,
  subject:
    row.subjectType === "user"
      ? { type: "user", id: row.subjectId }
      : { type: "group", id: row.subjectId },
});

/**
 * A synchronous transaction. Every statement inside one runs with `.run()`, `.all()` or
 * `.get()` and nothing is awaited, so SQLite commits exactly the work the callback did.
 */
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Insert rows in batches that stay below SQLite's bound-parameter limit. */
function insertChunked<T extends SQLiteTable>(
  tx: Transaction,
  table: T,
  rows: readonly T["$inferInsert"][],
) {
  for (let start = 0; start < rows.length; start += 500)
    tx.insert(table)
      .values(rows.slice(start, start + 500))
      .run();
}

/** Records detached from a trashed item's path, persisted as JSON on its trash row. */
const detachedAccessSchema = z.object({
  grants: z.array(
    z.object({
      id: z.string(),
      subjectType: z.enum(["user", "group"]),
      subjectId: z.string(),
      path: z.string(),
      permission: permissionSchema,
    }),
  ),
  bookmarks: z.array(
    z.object({
      userId: z.string(),
      path: z.string(),
      starred: z.boolean(),
      accessedAt: z.number(),
      // Detached before visits were counted.
      visits: z.number().default(1),
    }),
  ),
  properties: z.array(
    z.object({
      path: z.string(),
      namespace: z.string(),
      name: z.string(),
      xml: z.string(),
    }),
  ),
  // Trash rows written before file requests existed have no such key.
  fileRequests: FileRequestRecords.schema.default(FileRequestRecords.empty),
  // Only to undo a trash that never moved its item. Links earlier releases kept are not read.
  links: ShareRecords.undoSchema.optional(),
});
type DetachedAccess = z.infer<typeof detachedAccessSchema>;

/** How a revoked link's token is kept: hashed, as nothing needs the token itself again. */
const revokedTokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/**
 * How long a revoked link tells visitors it was turned off, and how many such records each owner
 * keeps. Older ones read as unknown links, like any token never issued.
 */
export const RevokedShares = {
  retentionMs: 90 * 24 * 60 * 60 * 1000,
  perOwner: 1_000,
} as const;

/** Remove revoked-link records past their retention: one search of the `revoked_at` index. */
function pruneRevoked(tx: Transaction, now: number) {
  tx.delete(revokedShares)
    .where(lte(revokedShares.revokedAt, now - RevokedShares.retentionMs))
    .run();
}

/** The access epoch, read in `reader`'s snapshot. */
function accessEpochOf(reader: Pick<Database, "all">) {
  const [row] = reader.all<{ value: number }>(
    sql`SELECT value FROM nimbus_access_epoch WHERE id = 0`,
  );
  if (!row)
    throw new Error(
      "The nimbus_access_epoch row is missing, so Nimbus cannot tell whether cached permissions are current. Restart Nimbus to rerun its migrations; no data was changed.",
    );
  return row.value;
}

/** Remember that `link`, just deleted, was turned off, within each owner's bound. */
function rememberRevoked(
  tx: Transaction,
  link: Pick<Share, "token" | "createdBy">,
  now: number,
) {
  tx.insert(revokedShares)
    .values({
      tokenHash: revokedTokenHash(link.token),
      owner: link.createdBy,
      revokedAt: now,
    })
    .onConflictDoNothing()
    .run();
  // Pruned on each write, so the table never outgrows its bounds between retention runs.
  pruneRevoked(tx, now);
  // The owner's records past the newest 1,000, found through the (owner, revoked_at) index.
  tx.delete(revokedShares)
    .where(
      inArray(
        revokedShares.tokenHash,
        tx
          .select({ tokenHash: revokedShares.tokenHash })
          .from(revokedShares)
          .where(eq(revokedShares.owner, link.createdBy))
          .orderBy(desc(revokedShares.revokedAt))
          // SQLite needs a LIMIT for an OFFSET; this one means "all the rest".
          .limit(Number.MAX_SAFE_INTEGER)
          .offset(RevokedShares.perOwner),
      ),
    )
    .run();
}

const trashColumns = {
  id: trash.id,
  path: trash.path,
  deletedBy: trash.deletedBy,
  deletedAt: trash.deletedAt,
  expiresAt: trash.expiresAt,
};

/**
 * Delete and return every file request, grant, bookmark, and dead property at or under a path.
 * Link targets are not kept with trash: see `ShareRecords`.
 */
function detach(tx: Transaction, path: string): DetachedAccess {
  const detached = {
    fileRequests: FileRequestRecords.detach(tx, path),
    grants: tx.select().from(grants).where(atOrUnder(grants.path, path)).all(),
    bookmarks: tx
      .select()
      .from(bookmarks)
      .where(atOrUnder(bookmarks.path, path))
      .all(),
    properties: tx
      .select()
      .from(davProperties)
      .where(atOrUnder(davProperties.path, path))
      .all(),
  };
  tx.delete(grants).where(atOrUnder(grants.path, path)).run();
  tx.delete(bookmarks).where(atOrUnder(bookmarks.path, path)).run();
  tx.delete(davProperties).where(atOrUnder(davProperties.path, path)).run();
  return detached;
}

/**
 * SELECTs of `columns` from `table` for rows at or under the path ?1, with ?2 = `?1/` and
 * ?3 = `?1` + "0" (see `atOrUnder`): exactly, or, with NOCASE, in any ASCII letter case. The
 * exact match and the descendants are separate SELECTs, so each is a search of a path index
 * (the NOCASE ones from migration 0009); with OR, SQLite would scan the NOCASE index instead.
 */
const atOrUnderPath = (
  columns: string,
  table: string,
  collation: "" | " COLLATE NOCASE",
  extra = "",
) => [
  `SELECT ${columns} FROM ${table} WHERE path = ?1${collation}${extra}`,
  `SELECT ${columns} FROM ${table} WHERE path >= ?2${collation} AND path < ?3${collation}${extra}`,
];

/**
 * Tables of records claimed under any spelling of a new path. File history is claimed at the
 * exact path only: a case-insensitive index on it would slow every rename and trash of a large
 * folder, whose history rows are all rewritten, and history grants no access.
 */
const caseFoldedTables = [
  "nimbus_grant",
  "nimbus_share_target",
  "nimbus_file_request",
  "nimbus_bookmark",
  "nimbus_dav_property",
];

/** Whether any record may need claiming at a vacant path: indexed probes, stopping at one. */
const recordsNear = [
  ...caseFoldedTables.flatMap((table) =>
    atOrUnderPath("1 AS found", table, " COLLATE NOCASE"),
  ),
  ...atOrUnderPath("1 AS found", "nimbus_file_version", ""),
  ...atOrUnderPath("1 AS found", "nimbus_file_identity", ""),
]
  .join(" UNION ALL ")
  .concat(" LIMIT 1");

/** Other spellings of ?1 that any record is kept at or under. */
const caseVariants = caseFoldedTables
  .flatMap((table) =>
    atOrUnderPath(
      "substr(path, 1, length(?1)) AS prefix",
      table,
      " COLLATE NOCASE",
      " AND substr(path, 1, length(?1)) <> ?1",
    ),
  )
  .join(" UNION ");

/**
 * Move file history at or under `from` to the same relative location under `to`, first
 * dropping history left at `to` by content removed outside Nimbus. Payloads of dropped
 * records are swept by version cleanup a day later.
 */
function relocateVersions(tx: Transaction, from: string, to: string) {
  tx.delete(fileVersions).where(atOrUnder(fileVersions.path, to)).run();
  tx.update(fileVersions)
    .set({ path: relocated(fileVersions.path, from, to) })
    .where(atOrUnder(fileVersions.path, from))
    .run();
}

/** A stored change, checked against the shapes the table allows. */
function toPendingChange(
  row: typeof pendingChanges.$inferSelect,
): PendingChange {
  if (row.kind === "move" && row.fromPath !== null && row.toPath !== null)
    return {
      id: row.id,
      identity: row.identity,
      owner: row.owner,
      kind: "move",
      from: row.fromPath,
      to: row.toPath,
    };
  if (row.kind !== "move" && row.trashId !== null)
    return {
      id: row.id,
      identity: row.identity,
      owner: row.owner,
      kind: row.kind,
      trashId: row.trashId,
    };
  // The table's check constraint rules this out.
  throw new Error(
    `Pending change ${row.id} (${row.kind}) is missing its trash id or paths, so Nimbus cannot finish or undo it. Nothing was changed; delete the row from nimbus_pending_change after checking the item by hand.`,
  );
}

export function createDriveStore(database: Database): DriveStore {
  // Writes of the item-by-item steps of moves, trash and restores, which batches run many of.
  const group = GroupCommit.of(database);
  return {
    async accessEpoch() {
      return accessEpochOf(database);
    },
    async getUser(id) {
      const [row] = await database.select().from(user).where(eq(user.id, id));
      return row
        ? {
            id: row.id,
            name: row.name,
            email: row.email,
            role: row.role ?? "user",
            banned: row.banned ?? false,
          }
        : null;
    },
    async listUsers() {
      const rows = await database.select().from(user).orderBy(user.name);
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role ?? "user",
        banned: row.banned ?? false,
      }));
    },
    async grantsForUser(userId) {
      const memberships = await database
        .select({ groupId: groupMembers.groupId })
        .from(groupMembers)
        .where(eq(groupMembers.userId, userId));
      const groupIds = memberships.map((row) => row.groupId);
      const rows = await database
        .select()
        .from(grants)
        .where(
          or(
            and(eq(grants.subjectType, "user"), eq(grants.subjectId, userId)),
            groupIds.length
              ? and(
                  eq(grants.subjectType, "group"),
                  inArray(grants.subjectId, groupIds),
                )
              : undefined,
          ),
        );
      return rows.map(toGrant);
    },
    async grantsForPath(path) {
      return (
        await database.select().from(grants).where(eq(grants.path, path))
      ).map(toGrant);
    },
    async saveGrant(grant) {
      await database
        .insert(grants)
        .values({
          id: grant.id,
          path: grant.path,
          subjectType: grant.subject.type,
          subjectId: grant.subject.id,
          permission: grant.permission,
        })
        .onConflictDoUpdate({
          target: [grants.subjectType, grants.subjectId, grants.path],
          set: { permission: grant.permission },
        });
    },
    async removeGrant(id) {
      await database.delete(grants).where(eq(grants.id, id));
    },
    async listGroups() {
      const rows = await database.select().from(groups).orderBy(groups.name);
      const members = await database.select().from(groupMembers);
      return rows.map((row) => ({
        ...row,
        memberIds: members
          .filter((member) => member.groupId === row.id)
          .map((member) => member.userId),
      }));
    },
    async saveGroup(group) {
      database.transaction((tx) => {
        tx.insert(groups)
          .values({ id: group.id, name: group.name })
          .onConflictDoUpdate({ target: groups.id, set: { name: group.name } })
          .run();
        tx.delete(groupMembers).where(eq(groupMembers.groupId, group.id)).run();
        if (group.memberIds.length)
          tx.insert(groupMembers)
            .values(
              group.memberIds.map((userId) => ({ groupId: group.id, userId })),
            )
            .run();
      });
    },
    async removeGroup(id) {
      database.transaction((tx) => {
        tx.delete(grants)
          .where(and(eq(grants.subjectType, "group"), eq(grants.subjectId, id)))
          .run();
        tx.delete(groups).where(eq(groups.id, id)).run();
      });
    },
    async createShare(share, accessEpoch) {
      return database.transaction(
        (tx) => {
          if (accessEpoch !== undefined) {
            const [row] = tx.all<{ value: number }>(
              sql`SELECT value FROM nimbus_access_epoch WHERE id = 0`,
            );
            if (row?.value !== accessEpoch) return false;
          }
          ShareRecords.create(tx, share);
          return true;
        },
        { behavior: "immediate" },
      );
    },
    async getShare(token) {
      return ShareRecords.byToken(database, token);
    },
    async shareById(id) {
      return ShareRecords.byId(database, id);
    },
    async listShares(userId) {
      return ShareRecords.byCreator(database, userId);
    },
    async shareSnapshot(id) {
      return database.transaction((tx) => {
        const share = ShareRecords.byId(tx, id);
        return share
          ? {
              share,
              members: ShareRecords.members(tx, id),
              accessEpoch: accessEpochOf(tx),
            }
          : null;
      });
    },
    async updateShare(link, { password, ...settings }) {
      return database.transaction(
        (tx): ShareWrite<Share> => {
          const held = ShareRecords.holds(tx, link, accessEpochOf(tx));
          if (held.kind !== "held") return held;
          const [row] = tx
            .update(shares)
            .set(
              password.kind === "keep"
                ? settings
                : { ...settings, passwordHash: password.hash },
            )
            .where(eq(shares.id, link.id))
            .returning()
            .all();
          return row
            ? { kind: "done", value: { ...row, targets: held.share.targets } }
            : { kind: "gone" };
        },
        { behavior: "immediate" },
      );
    },
    async removeShareMembers(link, paths) {
      return database.transaction(
        (tx): ShareWrite<"detached" | "deleted"> => {
          const held = ShareRecords.holds(tx, link, accessEpochOf(tx));
          if (held.kind !== "held") return held;
          const outcome = ShareRecords.detachTargets(tx, link.id, paths);
          return outcome
            ? { kind: "done", value: outcome }
            : { kind: "changed" };
        },
        { behavior: "immediate" },
      );
    },
    async revokeShare(which) {
      const now = Date.now();
      return database.transaction(
        (tx): ShareWrite<void> => {
          const held =
            which.kind === "checked"
              ? ShareRecords.holds(tx, which.link, accessEpochOf(tx))
              : ShareRecords.held(tx, which.id);
          if (held.kind !== "held") return held;
          tx.delete(shares).where(eq(shares.id, held.share.id)).run();
          rememberRevoked(tx, held.share, now);
          return { kind: "done", value: undefined };
        },
        { behavior: "immediate" },
      );
    },
    async wasShareRevoked(token) {
      return (
        (
          await database
            .select({ tokenHash: revokedShares.tokenHash })
            .from(revokedShares)
            .where(
              and(
                eq(revokedShares.tokenHash, revokedTokenHash(token)),
                gt(
                  revokedShares.revokedAt,
                  Date.now() - RevokedShares.retentionMs,
                ),
              ),
            )
        ).length > 0
      );
    },
    async pruneRevokedShares(now) {
      database.transaction((tx) => pruneRevoked(tx, now));
    },
    async claimDownload(id) {
      const claimed = await database
        .update(shares)
        .set({ downloadCount: sql`${shares.downloadCount} + 1` })
        .where(
          and(
            eq(shares.id, id),
            or(
              isNull(shares.maxDownloads),
              lt(shares.downloadCount, shares.maxDownloads),
            ),
          ),
        )
        .returning({ id: shares.id });
      return claimed.length > 0;
    },
    async refundDownload(id) {
      await database
        .update(shares)
        .set({ downloadCount: sql`${shares.downloadCount} - 1` })
        .where(and(eq(shares.id, id), gt(shares.downloadCount, 0)));
    },
    async addTrash(item) {
      const now = Date.now();
      return FileActivityStore.withQueued(database, (tx) => {
        const { removals, undo } = ShareRecords.removeFrom(tx, item.path);
        for (const { kind, share } of removals)
          if (kind === "deleted") rememberRevoked(tx, share, now);
        const detached = { ...detach(tx, item.path), links: undo };
        tx.insert(trash)
          .values({ ...item, detachedAccess: JSON.stringify(detached) })
          .run();
        // History waits at the item's trash location, where it never matches a live path.
        relocateVersions(tx, item.path, FileVersions.trashLocation(item.id));
        FileActivityStore.relocate(
          tx,
          item.path,
          FileVersions.trashLocation(item.id),
        );
        return removals;
      });
    },
    async getTrash(id) {
      return (
        (
          await database
            .select(trashColumns)
            .from(trash)
            .where(eq(trash.id, id))
        )[0] ?? null
      );
    },
    async detachedGrantsFor(id, userId) {
      const [row] = await database
        .select({ detachedAccess: trash.detachedAccess })
        .from(trash)
        .where(eq(trash.id, id));
      if (!row) return [];
      const parsed = detachedAccessSchema
        .pick({ grants: true })
        .safeParse(JSON.parse(row.detachedAccess));
      if (!parsed.success)
        throw new Error(
          `Nimbus could not read the saved grants of trash item ${id}: ${parsed.error.message}. The item is still in trash; nothing was changed.`,
        );
      const memberships = new Set(
        (
          await database
            .select({ groupId: groupMembers.groupId })
            .from(groupMembers)
            .where(eq(groupMembers.userId, userId))
        ).map((membership) => membership.groupId),
      );
      return parsed.data.grants
        .filter((grant) =>
          grant.subjectType === "user"
            ? grant.subjectId === userId
            : memberships.has(grant.subjectId),
        )
        .map(toGrant);
    },
    async listTrash(userId) {
      return database
        .select(trashColumns)
        .from(trash)
        .where(userId === null ? undefined : eq(trash.deletedBy, userId));
    },
    async restoreTrash(id, kind) {
      await FileActivityStore.withQueued(database, (tx) => {
        const item = tx.select().from(trash).where(eq(trash.id, id)).get();
        if (!item) return;
        const parsed = detachedAccessSchema.safeParse(
          JSON.parse(item.detachedAccess),
        );
        if (!parsed.success)
          throw new Error(
            `Nimbus could not read the saved sharing records for trash item ${id} (${item.path}): ${parsed.error.message}. The item is still in trash; restore was not completed.`,
          );
        // Records now at the vacant path were left by content removed outside Nimbus.
        detach(tx, item.path);
        ShareRecords.claim(tx, item.path);
        relocateVersions(tx, FileVersions.trashLocation(item.id), item.path);
        FileActivityStore.relocate(
          tx,
          FileVersions.trashLocation(item.id),
          item.path,
        );
        const userIds = new Set(
          tx
            .select({ id: user.id })
            .from(user)
            .all()
            .map((row) => row.id),
        );
        const groupIds = new Set(
          tx
            .select({ id: groups.id })
            .from(groups)
            .all()
            .map((row) => row.id),
        );
        // Accounts and groups removed while the item was in trash lose their records.
        const restoredGrants = parsed.data.grants.filter((row) =>
          (row.subjectType === "user" ? userIds : groupIds).has(row.subjectId),
        );
        const restoredBookmarks = parsed.data.bookmarks.filter((row) =>
          userIds.has(row.userId),
        );
        insertChunked(tx, grants, restoredGrants);
        const taken = parsed.data.links;
        if (kind === "undo" && taken) {
          const tokens = ShareRecords.undo(tx, taken, userIds);
          if (tokens.length)
            tx.delete(revokedShares)
              .where(
                inArray(revokedShares.tokenHash, tokens.map(revokedTokenHash)),
              )
              .run();
        }
        insertChunked(tx, bookmarks, restoredBookmarks);
        insertChunked(tx, davProperties, parsed.data.properties);
        FileRequestRecords.reattach(tx, parsed.data.fileRequests, userIds);
        tx.delete(trash).where(eq(trash.id, id)).run();
      });
    },
    async removeTrash(id) {
      await group.run((tx) => {
        tx.delete(trash).where(eq(trash.id, id)).run();
        // The item is gone for good, and its history with it.
        FileActivityStore.drop(tx, FileVersions.trashLocation(id));
      });
    },
    async listBookmarks(userId) {
      return database
        .select()
        .from(bookmarks)
        .where(eq(bookmarks.userId, userId));
    },
    async saveBookmark(userId, bookmark) {
      await database
        .insert(bookmarks)
        .values({ userId, ...bookmark })
        .onConflictDoUpdate({
          target: [bookmarks.userId, bookmarks.path],
          set: bookmark,
        });
    },
    async recordBookmark(userId, path, change, at) {
      const opened = change.type === "open";
      await database
        .insert(bookmarks)
        .values({
          userId,
          path,
          starred: opened ? false : change.starred,
          accessedAt: at,
          visits: opened ? 1 : 0,
        })
        .onConflictDoUpdate({
          target: [bookmarks.userId, bookmarks.path],
          set: opened
            ? { accessedAt: at, visits: sql`${bookmarks.visits} + 1` }
            : { starred: change.starred },
        });
    },
    async listAppPasswords(userId) {
      return database
        .select()
        .from(appPasswords)
        .where(eq(appPasswords.userId, userId));
    },
    async addAppPassword(password) {
      await database.insert(appPasswords).values(password);
    },
    async findAppPassword(tokenHash) {
      return (
        (
          await database
            .select()
            .from(appPasswords)
            .where(eq(appPasswords.tokenHash, tokenHash))
        )[0] ?? null
      );
    },
    async removeAppPassword(id, userId) {
      await database
        .delete(appPasswords)
        .where(and(eq(appPasswords.id, id), eq(appPasswords.userId, userId)));
    },
    fileRequests: createFileRequestStore(database),
    versions: createFileVersionStore(database),
    async hasRecordsNear(path) {
      return (
        database.$client
          .query<{ found: number }, [string, string, string]>(recordsNear)
          .get(path, `${path}/`, `${path}0`) !== null
      );
    },
    async caseVariants(path) {
      return database.$client
        .query<{ prefix: string }, [string, string, string]>(caseVariants)
        .all(path, `${path}/`, `${path}0`)
        .map((row) => row.prefix);
    },
    async claimVacant(path) {
      // Deletes only: a vacant path usually has no records, and these are index range scans.
      database.transaction((tx) => {
        ShareRecords.claim(tx, path);
        for (const table of [
          grants,
          bookmarks,
          davProperties,
          fileRequests,
          fileVersions,
          fileIdentities,
        ])
          tx.delete(table).where(atOrUnder(table.path, path)).run();
      });
    },
    async claimUndo(receiptId, expiresAt, now = Date.now()) {
      return database.transaction((tx) => {
        tx.delete(undoneReceipts)
          .where(lte(undoneReceipts.expiresAt, now))
          .run();
        return (
          tx
            .insert(undoneReceipts)
            .values({ id: receiptId, expiresAt })
            .onConflictDoNothing()
            .returning({ claimed: undoneReceipts.id })
            .all().length === 1
        );
      });
    },
    async releaseUndo(receiptId) {
      database
        .delete(undoneReceipts)
        .where(eq(undoneReceipts.id, receiptId))
        .run();
    },
    async addPendingChange(change) {
      await group.run((tx) =>
        tx
          .insert(pendingChanges)
          .values({
            id: change.id,
            kind: change.kind,
            identity: change.identity,
            trashId: change.kind === "move" ? null : change.trashId,
            fromPath: change.kind === "move" ? change.from : null,
            toPath: change.kind === "move" ? change.to : null,
            createdAt: Date.now(),
            owner: ServerRun.processId(),
          })
          .run(),
      );
    },
    async removePendingChange(id) {
      await group.run((tx) =>
        tx.delete(pendingChanges).where(eq(pendingChanges.id, id)).run(),
      );
    },
    async listPendingChanges() {
      return (await database.select().from(pendingChanges)).map(
        toPendingChange,
      );
    },
    async getPendingChange(id) {
      const [row] = await database
        .select()
        .from(pendingChanges)
        .where(eq(pendingChanges.id, id));
      return row ? toPendingChange(row) : null;
    },
    async movePath(from, to, settles) {
      await FileActivityStore.withQueued(database, (tx) => {
        if (settles !== undefined)
          tx.delete(pendingChanges).where(eq(pendingChanges.id, settles)).run();
        detach(tx, to);
        ShareRecords.claim(tx, to);
        relocateVersions(tx, from, to);
        FileActivityStore.relocate(tx, from, to);
        ShareRecords.relocate(tx, from, to);
        for (const table of [grants, bookmarks, davProperties])
          tx.update(table)
            .set({ path: relocated(table.path, from, to) })
            .where(atOrUnder(table.path, from))
            .run();
        FileRequestRecords.relocate(tx, from, to);
        // Library catalog rows move too, so a renamed or moved item keeps its id and added date.
        // Rows left at the vacant destination belong to content removed outside Nimbus.
        tx.delete(libraryItems).where(atOrUnder(libraryItems.path, to)).run();
        tx.update(libraryItems)
          .set({ path: relocated(libraryItems.path, from, to) })
          .where(atOrUnder(libraryItems.path, from))
          .run();
      });
      // The words index keeps its own rows: they move too, so nothing is read again.
      notifyContentMove(from, to);
    },
    async homeOf(userId) {
      const [row] = await database
        .select()
        .from(homes)
        .where(eq(homes.userId, userId));
      return row?.path ?? null;
    },
    async listHomes() {
      return database.select().from(homes);
    },
    async hasHomeWithin(path) {
      if (!path)
        return (await database.select().from(homes).limit(1)).length > 0;
      return (
        (
          await database
            .select()
            .from(homes)
            .where(atOrUnder(homes.path, path))
            .limit(1)
        ).length > 0
      );
    },
    async createHome(home, grant) {
      database.transaction((tx) => {
        tx.insert(homes).values(home).run();
        tx.insert(grants)
          .values({
            id: grant.id,
            path: grant.path,
            subjectType: grant.subject.type,
            subjectId: grant.subject.id,
            permission: grant.permission,
          })
          .onConflictDoUpdate({
            target: [grants.subjectType, grants.subjectId, grants.path],
            set: { permission: grant.permission },
          })
          .run();
      });
    },
    async listHomeContainers() {
      return (
        await database
          .select({ path: homeContainers.path })
          .from(homeContainers)
      ).map((row) => row.path);
    },
    async addHomeContainer(path) {
      await database
        .insert(homeContainers)
        .values({ path, createdAt: Date.now() });
    },
    async removeHomeContainer(path) {
      await database
        .delete(homeContainers)
        .where(eq(homeContainers.path, path));
    },
    async sharingAt(paths) {
      if (!paths.length) return { grants: [], links: [], fileRequests: [] };
      const at = [...paths];
      return {
        grants: database
          .select()
          .from(grants)
          .where(inArray(grants.path, at))
          .all()
          .map(toGrant),
        links: ShareRecords.at(database, at),
        fileRequests: database
          .select()
          .from(fileRequests)
          .where(inArray(fileRequests.path, at))
          .all(),
      };
    },
    async homeContainerSharingAllowed() {
      const row = database
        .select({ allowed: serverSettings.allowHomeContainerSharing })
        .from(serverSettings)
        .where(eq(serverSettings.id, 0))
        .get();
      return row?.allowed ?? false;
    },
    async setHomeContainerSharingAllowed(allowed, by) {
      // Older releases can share without taking a sharing scope. Check for peers while
      // holding the writer lock. A later starter must pass DatabaseFiles.probeWrite first.
      return database.transaction(
        (tx) => {
          if (
            !InstallationLock.isOnlyServer(
              getConfigRoot(),
              ServerRun.processId(),
            )
          )
            return "handover";
          const previous =
            tx
              .select({ allowed: serverSettings.allowHomeContainerSharing })
              .from(serverSettings)
              .where(eq(serverSettings.id, 0))
              .get()?.allowed ?? false;
          tx.insert(serverSettings)
            .values({
              id: 0,
              allowHomeContainerSharing: allowed,
              updatedAt: Date.now(),
              updatedBy: by,
            })
            .onConflictDoUpdate({
              target: serverSettings.id,
              set: {
                allowHomeContainerSharing: allowed,
                updatedAt: Date.now(),
                updatedBy: by,
              },
            })
            .run();
          return previous;
        },
        { behavior: "immediate" },
      );
    },
    async sharedPaths() {
      const paths = (
        table:
          | typeof grants
          | typeof fileRequests
          | typeof bookmarks
          | typeof libraryFolders,
      ) =>
        database
          .selectDistinct({ path: table.path })
          .from(table)
          .all()
          .map((row) => row.path);
      return {
        grants: paths(grants),
        links: ShareRecords.paths(database),
        fileRequests: paths(fileRequests),
        bookmarks: paths(bookmarks),
        libraryFolders: paths(libraryFolders),
      };
    },
    async davProperties(paths) {
      const result = new Map<
        string,
        { namespace: string; name: string; xml: string }[]
      >();
      // Stay well below SQLite's bound-parameter limit for large folder listings.
      for (let start = 0; start < paths.length; start += 500) {
        const rows = await database
          .select()
          .from(davProperties)
          .where(inArray(davProperties.path, paths.slice(start, start + 500)));
        for (const { path, ...property } of rows)
          result.set(path, [...(result.get(path) ?? []), property]);
      }
      return result;
    },
    async patchDavProperties(path, set, remove) {
      database.transaction((tx) => {
        for (const property of remove)
          tx.delete(davProperties)
            .where(
              and(
                eq(davProperties.path, path),
                eq(davProperties.namespace, property.namespace),
                eq(davProperties.name, property.name),
              ),
            )
            .run();
        for (const property of set)
          tx.insert(davProperties)
            .values({ path, ...property })
            .onConflictDoUpdate({
              target: [
                davProperties.path,
                davProperties.namespace,
                davProperties.name,
              ],
              set: { xml: property.xml },
            })
            .run();
      });
    },
    async copyDavProperties(from, to) {
      database.transaction((tx) => {
        tx.delete(davProperties).where(atOrUnder(davProperties.path, to)).run();
        const rows = tx
          .select()
          .from(davProperties)
          .where(atOrUnder(davProperties.path, from))
          .all();
        insertChunked(
          tx,
          davProperties,
          rows.map((row) => ({
            ...row,
            path: to + row.path.slice(from.length),
          })),
        );
      });
    },
  };
}
