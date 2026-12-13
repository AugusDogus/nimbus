import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, driveError } from "@nimbus/api/drive-runtime";
import {
  Listening,
  book,
  progress,
  update,
  type Book,
} from "./implementation/listening";
import type { ListeningUpdate } from "./contracts/listening";
import type { Database } from "./db";
import { listening, fileIdentities } from "./db/schema";

function read(db: Database, item: Book) {
  return db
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
}

/** A tab left open on another device cannot silently overwrite newer progress or bookmarks. */
function write(db: Database, item: Book, input: ListeningUpdate) {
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
const store = (db: Database) =>
  Listening.of({
    read: (item) => check("load listening progress", () => read(db, item)),
    write: (item, input) =>
      check("save listening progress", () => write(db, item, input)),
  });

export const listeningLayer = (db: Database) =>
  Layer.succeed(Listening, store(db));

export const ListeningStore = {
  book: (...args: Parameters<typeof book>) =>
    book(...args).pipe(Effect.mapError(driveError), Effect.runSync),
  load: (db: Database, item: Book) =>
    progress(item).pipe(
      Effect.provideService(Listening, store(db)),
      Effect.mapError(driveError),
      Effect.runSync,
    ),
  save: (db: Database, item: Book, input: ListeningUpdate) =>
    update(item, input).pipe(
      Effect.provideService(Listening, store(db)),
      Effect.mapError(driveError),
      Effect.runSync,
    ),
} as const;
