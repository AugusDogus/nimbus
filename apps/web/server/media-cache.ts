import { Database } from "bun:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { FileKind } from "@/lib/file-kind";
import { MediaDetails } from "./contracts/media";
import { DatabaseFiles } from "./db/database-files";
import type { FileVersion } from "./file-version";

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(MediaDetails));

// Refresh only old rows of a kind whose details changed, including on the next background
// crawl: audio after adding chapters, books after naming their format and protection, then after
// finding covers declared as image/jpg.
const kindVersions: Partial<Record<FileKind["type"], string>> = {
  audio: "audio2:",
  book: "book3:",
};
const cacheVersion = (relative: string, version: FileVersion) =>
  (kindVersions[FileKind.of(relative).type] ?? "") + version;

/** Rebuildable, shared across handovers. Only a verified file version can satisfy a read. */
function open(directory: string) {
  const file = path.join(directory, "media-details-v1.db");
  closeSync(openSync(file, "a", 0o600));
  DatabaseFiles.restrict(file);
  const db = new Database(file, { strict: true });
  try {
    db.run("PRAGMA busy_timeout = 25");
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");
    db.run(
      "CREATE TABLE IF NOT EXISTS media (path TEXT PRIMARY KEY, version TEXT NOT NULL, facts TEXT NOT NULL)",
    );
    const lookup = db.query<{ facts: string }, [string, string]>(
      "SELECT facts FROM media WHERE path=? AND version=?",
    );
    const cached = db.query("SELECT 1 FROM media WHERE path=? AND version=?");
    const save = db.query(
      "INSERT OR REPLACE INTO media (path, version, facts) VALUES (?, ?, ?)",
    );
    return {
      db,
      has: (relative: string, version: FileVersion) =>
        !!cached.get(relative, cacheVersion(relative, version)),
      get(relative: string, version: FileVersion) {
        const row = lookup.get(relative, cacheVersion(relative, version));
        return row ? Option.getOrUndefined(decode(row.facts)) : undefined;
      },
      put(relative: string, version: FileVersion, details: MediaDetails) {
        if (details.kind !== "none")
          save.run(
            relative,
            cacheVersion(relative, version),
            JSON.stringify(details),
          );
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type MediaCache = ReturnType<typeof open>;
let current: MediaCache | undefined;

/** The request-side connection lives until the server has drained its last request. */
function connect(directory: string) {
  try {
    current = open(directory);
  } catch (error) {
    console.warn(
      "Nimbus could not open the media cache. Previews will read file headers on demand.",
      error,
    );
  }
  return () => {
    current?.close();
    current = undefined;
  };
}

export const MediaCache = { open, connect, current: () => current } as const;
