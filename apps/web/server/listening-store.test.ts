import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import type { ListeningUpdate } from "./contracts/listening";
import type { Database } from "./db";
import { openTestDrive } from "./drive-testing";
import {
  progress,
  update as write,
  type Book,
} from "./implementation/listening";
import { listeningLayer } from "./listening-store";
import { fileIdentities } from "./db/schema";

const load = (db: Database, item: Book) =>
  progress(item).pipe(Effect.provide(listeningLayer(db)), Effect.runSync);
const save = (db: Database, item: Book, input: ListeningUpdate) =>
  write(item, input).pipe(Effect.provide(listeningLayer(db)), Effect.runSync);

test("listening belongs to one reader and follows moves, rejects stale writes and resets on replacement", async () => {
  const drive = await openTestDrive();
  try {
    const book = { path: "a.m4b", version: "100:3", userId: "alice" };
    const update = {
      path: book.path,
      version: book.version,
      positionMs: 34500,
      bookmarks: [17000, 500],
      speed: 125,
      revision: 0,
    };
    expect(save(drive.db, book, update)).toBe(1);
    expect(save(drive.db, book, { ...update, positionMs: 1 })).toBeNull();
    expect(load(drive.db, { ...book, userId: "bob" })).toMatchObject({
      bookmarks: [],
      positionMs: 0,
    });
    drive.db.update(fileIdentities).set({ path: "renamed.m4b" }).run();
    const moved = { ...book, path: "renamed.m4b" };
    expect(load(drive.db, moved)).toMatchObject({
      positionMs: 34500,
      bookmarks: [500, 17000],
      speed: 125,
      revision: 1,
    });
    const replaced = { ...moved, version: "500:5" };
    expect(load(drive.db, replaced)).toMatchObject({
      bookmarks: [],
      positionMs: 0,
    });
    expect(save(drive.db, replaced, { ...update, revision: 1 })).toBeNull();
    drive.db.delete(fileIdentities).run();
    expect(load(drive.db, moved).revision).toBe(0);
  } finally {
    await drive.close();
  }
});
