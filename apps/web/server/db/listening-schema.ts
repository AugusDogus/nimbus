import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { fileIdentities } from "./file-activity-schema";

/** Listening follows Nimbus moves and is deleted with the account or file. */
export const listening = sqliteTable(
  "nimbus_listening",
  {
    fileId: integer("file_id")
      .notNull()
      .references(() => fileIdentities.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    revision: integer("revision").notNull(),
    positionMs: integer("position_ms").notNull(),
    speed: integer("speed").notNull(),
    bookmarks: text("bookmarks").notNull(),
  },
  (t) => [primaryKey({ columns: [t.fileId, t.userId] })],
);
