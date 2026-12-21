import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, driveError } from "@nimbus/api/drive-runtime";
import { Reading, progress, update, type Book } from "./implementation/reading";
import type { ReadingUpdate } from "./contracts/reading";
import type { Database } from "./db";
import { reading, fileIdentities } from "./db/schema";

function read(db: Database, item: Book) {
  return db
    .select({ state: reading })
    .from(reading)
    .innerJoin(fileIdentities, eq(fileIdentities.id, reading.fileId))
    .where(
      and(eq(reading.userId, item.userId), eq(fileIdentities.path, item.path)),
    )
    .get()?.state;
}

/** A tab left open on another device cannot silently move the place back. */
function write(db: Database, item: Book, input: ReadingUpdate) {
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
          `Could not identify the book ${item.path} while saving its reading position. The previous position is unchanged.`,
        );
      const owner = and(
        eq(reading.fileId, file.id),
        eq(reading.userId, item.userId),
      );
      const current = tx
        .select({ revision: reading.revision })
        .from(reading)
        .where(owner)
        .get();
      if ((current?.revision ?? 0) !== input.revision) return null;
      const state = {
        version: item.version,
        revision: input.revision + 1,
        location: input.location,
        fraction: input.fraction,
        chapter: input.chapter,
      };
      if (current) tx.update(reading).set(state).where(owner).run();
      else
        tx.insert(reading)
          .values({ ...state, userId: item.userId, fileId: file.id })
          .run();
      return state.revision;
    },
    { behavior: "immediate" },
  );
}

const store = (db: Database) =>
  Reading.of({
    read: (item) => check("load reading position", () => read(db, item)),
    write: (item, input) =>
      check("save reading position", () => write(db, item, input)),
  });

export const readingLayer = (db: Database) => Layer.succeed(Reading, store(db));

export const ReadingStore = {
  load: (db: Database, item: Book) =>
    progress(item).pipe(
      Effect.provideService(Reading, store(db)),
      Effect.mapError(driveError),
      Effect.runSync,
    ),
  save: (db: Database, item: Book, input: ReadingUpdate) =>
    update(item, input).pipe(
      Effect.provideService(Reading, store(db)),
      Effect.mapError(driveError),
      Effect.runSync,
    ),
} as const;
