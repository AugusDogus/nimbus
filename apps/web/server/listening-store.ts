import { and, eq } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { FileKind } from "@/lib/file-kind";
import { bookmarks, type ListeningUpdate } from "./contracts/listening";
import type { Database } from "./db";
import { listening, fileIdentities } from "./db/schema";
import { TRPCError } from "@trpc/server";
import type { readableFile } from "@nimbus/api/versions-router";

const decodeBookmarks = Schema.decodeUnknownSync(
  Schema.fromJsonString(bookmarks),
);

/** Moves keep the identity but change ctime. Replacing the audio starts a fresh timeline. */
function book(
  target: Awaited<ReturnType<typeof readableFile>>,
  userId: string,
) {
  if (FileKind.of(target.relative).type !== "audio")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose an audio file to save a listening position.",
    });
  return {
    path: target.relative,
    userId,
    version: `${target.stats.size}:${target.stats.mtimeMs}`,
  };
}
type Book = ReturnType<typeof book>;

function load(db: Database, item: Book) {
  const row = db
    .select({ state: listening })
    .from(listening)
    .innerJoin(fileIdentities, eq(fileIdentities.id, listening.fileId))
    .where(
      and(
        eq(listening.userId, item.userId),
        eq(fileIdentities.path, item.path),
      ),
    )
    .get()?.state;
  if (!row || row.version !== item.version)
    return {
      version: item.version,
      revision: row?.revision ?? 0,
      positionMs: 0,
      speed: 100,
      bookmarks: [],
    };
  return {
    version: item.version,
    revision: row.revision,
    positionMs: row.positionMs,
    speed: row.speed,
    bookmarks: decodeBookmarks(row.bookmarks),
  };
}

/** A tab left open on another device cannot silently overwrite newer progress or bookmarks. */
function save(db: Database, item: Book, input: ListeningUpdate) {
  if (input.version !== item.version) return null;
  return db.transaction(
    (tx) => {
      tx.insert(fileIdentities)
        .values({ path: item.path })
        .onConflictDoNothing()
        .run();
      const file = tx
        .select()
        .from(fileIdentities)
        .where(eq(fileIdentities.path, item.path))
        .get();
      if (!file)
        throw new Error(
          "Could not identify the audio file while saving progress.",
        );
      const owner = and(
        eq(listening.fileId, file.id),
        eq(listening.userId, item.userId),
      );
      const current = tx
        .select({ revision: listening.revision })
        .from(listening)
        .where(owner)
        .get();
      if ((current?.revision ?? 0) !== input.revision) return null;
      const state = {
        version: item.version,
        revision: input.revision + 1,
        positionMs: input.positionMs,
        speed: input.speed,
        bookmarks: JSON.stringify(
          [...new Set(input.bookmarks)].sort((a, b) => a - b),
        ),
      };
      if (current) tx.update(listening).set(state).where(owner).run();
      else
        tx.insert(listening)
          .values({ ...state, userId: item.userId, fileId: file.id })
          .run();
      return state.revision;
    },
    { behavior: "immediate" },
  );
}
export const ListeningStore = { book, load, save } as const;
