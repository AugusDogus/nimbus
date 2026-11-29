import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  resetActivityForTest,
  setActivitySink,
} from "@nimbus/api/file-activity";
import {
  openTestDrive,
  type TestAccount,
  type TestDrive,
} from "./drive-testing";
import { FileActivityStore } from "./file-activity-store";
import { FilePanel } from "./file-panel";

/** What the preview's Sharing and Activity sections show to each reader. */
describe("file panel access", () => {
  let drive: TestDrive;
  beforeEach(async () => {
    resetActivityForTest();
    drive = await openTestDrive();
    setActivitySink(FileActivityStore.sink(drive.db));
  });
  afterEach(async () => {
    resetActivityForTest();
    await drive.close();
  });

  const activity = async (who: TestAccount, path: string) =>
    (
      await FilePanel.activityOf(
        drive.db,
        drive.store,
        await drive.access(who),
        path,
        { limit: 20 },
      )
    ).events;

  test("a move never names a folder the reader cannot open", async () => {
    await drive.write("private/report.pdf");
    await drive.write("team/.keep");
    await drive.grant("team", "alice", "read");
    await drive.caller("owner").files.move({
      sourcePath: "private/report.pdf",
      destinationPath: "team",
    });
    expect((await activity("alice", "team/report.pdf"))[0]).toMatchObject({
      actor: { kind: "person", name: "owner" },
      event: { kind: "moved", from: null, to: "team" },
    });
    expect((await activity("owner", "team/report.pdf"))[0]).toMatchObject({
      actor: { kind: "you" },
      event: { kind: "moved", from: "private", to: "team" },
    });
  });

  test("who was given access shows only to those who manage sharing", async () => {
    await drive.write("team/plan.txt");
    await drive.grant("team", "alice", "read");
    await drive.caller("owner").access.grant({
      path: "team/plan.txt",
      subject: { type: "user", id: "bob" },
      permission: "write",
    });
    await drive.caller("owner").shares.create({
      path: "team/plan.txt",
      expiresAt: null,
      mode: "view",
    });
    expect(
      (await activity("alice", "team/plan.txt")).map((entry) => entry.event),
    ).toEqual([{ kind: "sharing_changed" }, { kind: "sharing_changed" }]);
    expect(
      (await activity("owner", "team/plan.txt")).map((entry) => entry.event),
    ).toEqual([
      { kind: "link_created", mode: "view" },
      { kind: "access_added", subject: "bob", permission: "write" },
    ]);
  });

  test("someone without access is refused before the item is looked up", async () => {
    await drive.write("private/a.txt");
    await expect(
      FilePanel.readableItem(await drive.access("bob"), "private/a.txt"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      FilePanel.readableItem(await drive.access("bob"), "private/missing.txt"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
