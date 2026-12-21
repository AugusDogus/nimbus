import { expect, test } from "bun:test";
import { openTestDrive } from "./drive-testing";
import { ReadingStore } from "./reading-store";
import { fileIdentities } from "./db/schema";

test("a reading position belongs to one reader and follows moves, rejects stale writes and resets on replacement", async () => {
  const drive = await openTestDrive();
  try {
    const book = { path: "a.epub", version: "100:3", userId: "alice" };
    const update = {
      path: book.path,
      version: book.version,
      revision: 0,
      location: "epubcfi(/6/4!/4/2/1:0)",
      fraction: 0.25,
      chapter: "Chapter 2",
    };
    expect(ReadingStore.save(drive.db, book, update)).toBe(1);
    expect(
      ReadingStore.save(drive.db, book, { ...update, fraction: 0.1 }),
    ).toBeNull();
    expect(
      ReadingStore.load(drive.db, { ...book, userId: "bob" }),
    ).toMatchObject({ location: null, fraction: 0, chapter: null });
    drive.db.update(fileIdentities).set({ path: "renamed.epub" }).run();
    const moved = { ...book, path: "renamed.epub" };
    expect(ReadingStore.load(drive.db, moved)).toEqual({
      version: "100:3",
      revision: 1,
      location: "epubcfi(/6/4!/4/2/1:0)",
      fraction: 0.25,
      chapter: "Chapter 2",
    });
    const replaced = { ...moved, version: "500:5" };
    expect(ReadingStore.load(drive.db, replaced)).toMatchObject({
      location: null,
      fraction: 0,
      revision: 1,
    });
    expect(
      ReadingStore.save(drive.db, replaced, { ...update, revision: 1 }),
    ).toBeNull();
    expect(
      ReadingStore.save(drive.db, replaced, {
        ...update,
        version: "500:5",
        revision: 1,
      }),
    ).toBe(2);
    drive.db.delete(fileIdentities).run();
    expect(ReadingStore.load(drive.db, moved).revision).toBe(0);
  } finally {
    await drive.close();
  }
});
