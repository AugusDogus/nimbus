import {
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { fileIdentities } from "./file-activity-schema";

/** A reader's place in a book follows Nimbus moves and is deleted with the account or file. */
export const reading = sqliteTable(
  "nimbus_reading",
  {
    fileId: integer("file_id")
      .notNull()
      .references(() => fileIdentities.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    revision: integer("revision").notNull(),
    location: text("location").notNull(),
    fraction: real("fraction").notNull(),
    chapter: text("chapter"),
  },
  (t) => [primaryKey({ columns: [t.fileId, t.userId] })],
);
