import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ActivityActor,
  FileActivityQueue,
  flushActivity,
  resetActivityForTest,
  setActivitySink,
  type RecordedActivity,
} from "@nimbus/api/file-activity";
import { commitStagedFile, stageFile } from "@nimbus/api/file-content";
import { openTestDrive, type TestDrive } from "./drive-testing";
import { FileActivityStore } from "./file-activity-store";

/** File histories through the operations that move them, on the real SQLite store. */
describe("file activity", () => {
  let drive: TestDrive;
  let batches: number[];
  beforeEach(async () => {
    resetActivityForTest();
    drive = await openTestDrive();
    batches = [];
    const write = FileActivityStore.sink(drive.db);
    setActivitySink(async (events: RecordedActivity[]) => {
      batches.push(events.length);
      await write(events);
    });
  });
  afterEach(async () => {
    resetActivityForTest();
    await drive.close();
  });

  const history = async (path: string) => {
    await flushActivity();
    return (
      await FileActivityStore.list(drive.db, path, { limit: 50 })
    ).events.map((event) => event.activity);
  };

  test("a renamed and moved file keeps its history under its new path", async () => {
    await drive.write("inbox/photo.jpg");
    await drive.write("album/.keep");
    const owner = drive.caller("owner");
    FileActivityQueue.record("inbox/photo.jpg", ActivityActor.link, {
      action: "uploaded",
    });
    // The upload is still queued when the rename runs: the rename's transaction writes it first.
    await owner.files.rename({ path: "inbox/photo.jpg", newName: "beach.jpg" });
    await owner.files.move({
      sourcePath: "inbox/beach.jpg",
      destinationPath: "album",
    });
    expect(await history("album/beach.jpg")).toEqual([
      { action: "moved", from: "inbox", to: "album" },
      { action: "renamed", from: "photo.jpg" },
      { action: "uploaded" },
    ]);
    expect(await history("inbox/photo.jpg")).toEqual([]);
    expect(await history("inbox/beach.jpg")).toEqual([]);
  });

  test("a folder's move takes the histories of the files inside it along", async () => {
    await drive.write("trip/day 1/a.jpg");
    FileActivityQueue.record(
      "trip/day 1/a.jpg",
      ActivityActor.of({ id: "owner", name: "Owner", email: "o@x.test" }),
      { action: "edited" },
    );
    await flushActivity();
    await drive.caller("owner").files.rename({ path: "trip", newName: "2026" });
    expect(await history("2026/day 1/a.jpg")).toEqual([{ action: "edited" }]);
  });

  test("history waits in trash and comes back with a restore; purging ends it", async () => {
    await drive.write("notes.txt");
    const owner = drive.caller("owner");
    FileActivityQueue.record("notes.txt", ActivityActor.link, {
      action: "uploaded",
    });
    const { trashId } = await owner.files.delete({ path: "notes.txt" });
    expect(await history("notes.txt")).toEqual([]);
    await owner.trash.restore({ id: trashId });
    expect(await history("notes.txt")).toEqual([
      { action: "restored" },
      { action: "trashed" },
      { action: "uploaded" },
    ]);
    const again = await owner.files.delete({ path: "notes.txt" });
    await owner.trash.purge({ id: again.trashId });
    const left = drive.sqlite
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM nimbus_file_activity",
      )
      .get();
    expect(left?.count).toBe(0);
  });

  test("new content at a path never inherits the history of content removed outside Nimbus", async () => {
    FileActivityQueue.record("gone.txt", ActivityActor.link, {
      action: "uploaded",
    });
    await flushActivity();
    // gone.txt was deleted on disk without Nimbus; an editor now writes a new file there.
    await drive.write("staged.tmp", "new");
    await drive.caller("owner").files.move({
      sourcePath: "staged.tmp",
      destinationPath: "",
      name: "gone.txt",
    });
    expect(await history("gone.txt")).toEqual([
      { action: "renamed", from: "staged.tmp" },
    ]);
  });

  test("a file written through the shared commit path is uploaded, then edited, by its writer", async () => {
    await drive.write("alice/.keep");
    await drive.grant("alice", "alice", "write");
    const write = async (content: string) =>
      commitStagedFile(
        {
          userId: "alice",
          drive: drive.store,
          authorize: () => drive.access("alice"),
        },
        "alice/notes.txt",
        await stageFile(content, drive.absolute("alice/notes.txt")),
        () => true,
      );
    await write("first");
    await write("second");
    await flushActivity();
    const events = (
      await FileActivityStore.list(drive.db, "alice/notes.txt", { limit: 10 })
    ).events;
    expect(events.map((event) => event.activity)).toEqual([
      { action: "edited" },
      { action: "uploaded" },
    ]);
    expect(events[0]?.actor).toEqual({
      type: "user",
      id: "alice",
      label: "alice",
    });
  });

  test("sharing changes are recorded with the item", async () => {
    await drive.write("plan.pdf");
    const owner = drive.caller("owner");
    await owner.access.grant({
      path: "plan.pdf",
      subject: { type: "user", id: "alice" },
      permission: "write",
    });
    await owner.shares.create({
      path: "plan.pdf",
      expiresAt: null,
      mode: "view",
    });
    expect(await history("plan.pdf")).toEqual([
      { action: "link_created", mode: "view" },
      {
        action: "access_added",
        subject: { type: "user", id: "alice" },
        permission: "write",
      },
    ]);
  });

  test("an upload of many files is written in a few batches, not one commit per file", async () => {
    const owner = ActivityActor.of({
      id: "owner",
      name: "Owner",
      email: "owner@example.test",
    });
    for (let index = 0; index < 1_200; index++)
      FileActivityQueue.record(`burst/${index}.jpg`, owner, {
        action: "uploaded",
      });
    // Recording waits for nothing: no row exists until the queue is flushed.
    const rows = () =>
      drive.sqlite
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM nimbus_file_activity",
        )
        .get()?.count;
    expect(rows()).toBe(0);
    await flushActivity();
    expect(batches).toEqual([500, 500, 200]);
    expect(rows()).toBe(1_200);
  });

  test("lists newest first, a page at a time", async () => {
    for (let index = 0; index < 5; index++)
      FileActivityQueue.record("log.txt", ActivityActor.link, {
        action: index % 2 ? "edited" : "uploaded",
      });
    await flushActivity();
    const first = await FileActivityStore.list(drive.db, "log.txt", {
      limit: 3,
    });
    expect(first.more).toBe(true);
    const last = first.events.at(-1);
    const second = await FileActivityStore.list(drive.db, "log.txt", {
      limit: 3,
      before: last?.id,
    });
    expect(second.more).toBe(false);
    expect([...first.events, ...second.events].map((e) => e.id)).toEqual(
      [...first.events, ...second.events]
        .map((e) => e.id)
        .sort((a, b) => b - a),
    );
    expect(first.events.length + second.events.length).toBe(5);
  });
});
