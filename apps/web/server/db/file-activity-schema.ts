import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/**
 * A file or folder's lasting identity: the item now at `path`. Nimbus rewrites `path` when it
 * renames, moves, trashes or restores the item, as it does for links and grants, so the item's
 * history (`nimbus_file_activity`) stays with it under one id. Content removed outside Nimbus
 * leaves a row at a vacant path, which is dropped before new content takes that path.
 */
export const fileIdentities = sqliteTable("nimbus_file_identity", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  path: text("path").notNull().unique(),
});

/** What happened to an item, newest last; see FileActivity in @nimbus/api/file-activity. */
export const fileActivity = sqliteTable(
  "nimbus_file_activity",
  {
    /**
     * Order of events, newest highest. Events read from the older audit log (ActivityBackfill)
     * are below zero, before every recorded one, in the order the audit log has them.
     */
    id: integer("id").primaryKey({ autoIncrement: true }),
    fileId: integer("file_id")
      .notNull()
      .references(() => fileIdentities.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    action: text("action").notNull(),
    /** The account that acted, or null for someone using an upload link. Not a reference: history outlives accounts. */
    actorId: text("actor_id"),
    /** The actor's name when it happened, shown once the account is gone. */
    actorLabel: text("actor_label"),
    /** The rest of the event, as FileActivity has it, without its action. */
    details: text("details", { mode: "json" }).$type<Record<string, unknown>>(),
  },
  (table) => [
    index("nimbus_file_activity_file").on(table.fileId, table.id),
    index("nimbus_file_activity_at").on(table.at),
  ],
);

/**
 * Reading earlier history from the audit log, once (see ActivityBackfill), one row (id 0):
 * claimed with the cutoff and id offset it keeps for every run, and its progress.
 */
export const activityBackfill = sqliteTable(
  "nimbus_activity_backfill",
  {
    id: integer("id").primaryKey(),
    /** Audit events before this time are read; later ones were recorded as history already. */
    cutoff: integer("cutoff").notNull(),
    /** An audit event's history event has the audit event's id less this. */
    idOffset: integer("id_offset").notNull(),
    /** Audit events with lower ids are done. */
    nextAuditId: integer("next_audit_id").notNull().default(0),
    finishedAt: integer("finished_at"),
  },
  () => [check("nimbus_activity_backfill_single_row", sql`id = 0`)],
);
