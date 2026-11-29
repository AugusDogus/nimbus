import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ActivityActor,
  FileActivityQueue,
  flushActivity,
  resetActivityForTest,
  setActivitySink,
  type RecordedActivity,
} from "@nimbus/api/file-activity";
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
