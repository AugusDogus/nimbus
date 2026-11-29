import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
