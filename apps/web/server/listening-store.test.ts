import { expect, test } from "bun:test";
import { openTestDrive } from "./drive-testing";
import { ListeningStore } from "./listening-store";
import { fileIdentities } from "./db/schema";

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
    expect(ListeningStore.save(drive.db, book, update)).toBe(1);
    expect(
      ListeningStore.save(drive.db, book, { ...update, positionMs: 1 }),
    ).toBeNull();
    expect(
      ListeningStore.load(drive.db, { ...book, userId: "bob" }),
    ).toMatchObject({ bookmarks: [], positionMs: 0 });
    drive.db.update(fileIdentities).set({ path: "renamed.m4b" }).run();
    const moved = { ...book, path: "renamed.m4b" };
    expect(ListeningStore.load(drive.db, moved)).toMatchObject({
      positionMs: 34500,
      bookmarks: [500, 17000],
      speed: 125,
      revision: 1,
    });
    const replaced = { ...moved, version: "500:5" };
    expect(ListeningStore.load(drive.db, replaced)).toMatchObject({
      bookmarks: [],
      positionMs: 0,
    });
    expect(
      ListeningStore.save(drive.db, replaced, { ...update, revision: 1 }),
    ).toBeNull();
    drive.db.delete(fileIdentities).run();
    expect(ListeningStore.load(drive.db, moved).revision).toBe(0);
  } finally {
    await drive.close();
  }
});
