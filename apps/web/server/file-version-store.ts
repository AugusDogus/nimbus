import { desc, eq, inArray, lt, type SQL } from "drizzle-orm";
import type { FileVersionStore } from "@nimbus/api/file-versions";
import type { Database } from "./db";
import { GroupCommit } from "./db/group-commit";
import { atOrUnder } from "./db/path-prefix";
import { fileVersions } from "./db/schema";

export function createFileVersionStore(database: Database): FileVersionStore {
  // Emptying trash removes the history of many items at once; their removals commit together.
  const removeWhere = async (condition: SQL) =>
    GroupCommit.of(database).run((tx) =>
      tx.delete(fileVersions).where(condition).returning().all(),
    );
  return {
    async add(version) {
      await database.insert(fileVersions).values(version);
    },
    async list(path) {
      return database
        .select()
        .from(fileVersions)
        .where(eq(fileVersions.path, path))
        .orderBy(desc(fileVersions.archivedAt), desc(fileVersions.id));
    },
    async get(id) {
      const [row] = await database
        .select()
        .from(fileVersions)
        .where(eq(fileVersions.id, id));
      return row ?? null;
    },
    async remove(ids) {
      return ids.length ? removeWhere(inArray(fileVersions.id, [...ids])) : [];
    },
    async removeAt(path) {
      return removeWhere(atOrUnder(fileVersions.path, path));
    },
    async archivedBefore(cutoff) {
      return database
        .select()
        .from(fileVersions)
        .where(lt(fileVersions.archivedAt, cutoff));
    },
    async existing(ids) {
      if (!ids.length) return new Set();
      const rows = await database
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(inArray(fileVersions.id, [...ids]));
      return new Set(rows.map((row) => row.id));
    },
  };
}
