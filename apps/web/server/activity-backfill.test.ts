import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { flushAudit, resetAuditForTest, setAuditSink } from "@nimbus/api/audit";
import {
  flushActivity,
  resetActivityForTest,
  setActivitySink,
} from "@nimbus/api/file-activity";
import { ActivityBackfill } from "./activity-backfill";
import { createAuditSink } from "./audit-log";
import {
  openTestDrive,
  type TestAccount,
  type TestDrive,
} from "./drive-testing";
import { FileActivityStore } from "./file-activity-store";
import { FilePanel } from "./file-panel";

/**
 * Earlier history read from the audit log, on the real SQLite store: what was done through
 * Nimbus is recorded in the audit log, then the file activity tables are emptied, as a server
 * from before file activity was recorded left them.
 */
describe("activity backfill", () => {
  let drive: TestDrive;
  beforeEach(async () => {
    resetActivityForTest();
    resetAuditForTest();
    drive = await openTestDrive();
    setActivitySink(FileActivityStore.sink(drive.db));
    setAuditSink(createAuditSink(drive.db));
  });
  afterEach(async () => {
    resetActivityForTest();
    resetAuditForTest();
    await drive.close();
  });

  /** Forget file activity, as a server that never recorded it; the audit log stays. */
  const olderServer = async () => {
    await flushActivity();
    await flushAudit();
    drive.sqlite.run("DELETE FROM nimbus_file_activity");
    drive.sqlite.run("DELETE FROM nimbus_file_identity");
    // Later events must not share the last older one's millisecond.
    await Bun.sleep(5);
  };
  const backfill = (
    options: Partial<Parameters<typeof ActivityBackfill.run>[1]> = {},
  ) => ActivityBackfill.run(drive.sqlite, { dataRoot: drive.root, ...options });
  const activity = async (who: TestAccount, path: string) =>
    (
      await FilePanel.activityOf(
        drive.db,
        drive.store,
        await drive.access(who),
        path,
        {
          limit: 50,
        },
      )
    ).events.map((entry) => entry.event);
  const count = () =>
    drive.sqlite
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM nimbus_file_activity",
      )
      .get()?.n;

  test("an older shared file shows its sharing in Activity, before what was recorded since", async () => {
    await drive.write("team/report.pdf");
    await drive.grant("team", "alice", "read");
    const owner = drive.caller("owner");
    await owner.shares.create({
      path: "team/report.pdf",
      expiresAt: null,
      mode: "view",
    });
    await owner.access.grant({
      path: "team/report.pdf",
      subject: { type: "user", id: "bob" },
      permission: "write",
    });
    await olderServer();
    // Recorded since: in the audit log too, and never read again from there.
    await owner.access.grant({
      path: "team/report.pdf",
      subject: { type: "user", id: "carol" },
      permission: "read",
    });
    await flushAudit();
    expect(await backfill()).toMatchObject({ kind: "finished", written: 2 });
    expect(await activity("owner", "team/report.pdf")).toEqual([
      { kind: "access_added", subject: "carol", permission: "read" },
      { kind: "access_added", subject: "bob", permission: "write" },
      { kind: "link_created", mode: "view", others: 0 },
    ]);
    // Anyone who can open it sees that its sharing changed, not who has it or the links.
    expect(await activity("alice", "team/report.pdf")).toEqual([
      { kind: "sharing_changed" },
      { kind: "sharing_changed" },
      { kind: "sharing_changed" },
    ]);
  });

  test("pages from recorded history into the earlier events", async () => {
    await drive.write("a.txt");
    const owner = drive.caller("owner");
    for (const id of ["alice", "bob", "carol"])
      await owner.access.grant({
        path: "a.txt",
        subject: { type: "user", id },
        permission: "read",
      });
    await olderServer();
    await backfill();
    const access = await drive.access("owner");
    const first = await FilePanel.activityOf(
      drive.db,
      drive.store,
      access,
      "a.txt",
      {
        limit: 2,
      },
    );
    expect(first.next).not.toBeNull();
    const rest = await FilePanel.activityOf(
      drive.db,
      drive.store,
      access,
      "a.txt",
      {
        limit: 2,
        before: first.next ?? undefined,
      },
    );
    expect(
      [...first.events, ...rest.events].map((entry) => entry.event),
    ).toEqual([
      { kind: "access_added", subject: "carol", permission: "read" },
      { kind: "access_added", subject: "bob", permission: "read" },
      { kind: "access_added", subject: "alice", permission: "read" },
    ]);
    expect(rest.next).toBeNull();
  });

  test("a file renamed before history began keeps its link's events; one at its old path does not", async () => {
    await drive.write("a.txt");
    const owner = drive.caller("owner");
    await owner.shares.create({
      path: "a.txt",
      expiresAt: null,
      mode: "download",
    });
    await owner.files.rename({ path: "a.txt", newName: "b.txt" });
    await drive.write("a.txt", "another file");
    await owner.access.grant({
      path: "a.txt",
      subject: { type: "user", id: "alice" },
      permission: "read",
    });
    await olderServer();
    expect(await backfill()).toMatchObject({
      kind: "finished",
      written: 1,
      skipped: { "moved-meanwhile": 1 },
    });
    expect(await activity("owner", "b.txt")).toEqual([
      { kind: "link_created", mode: "download", others: 0 },
    ]);
    expect(await activity("owner", "a.txt")).toEqual([]);
  });

  test("history goes to Trash and back with its file", async () => {
    await drive.write("notes.txt");
    const owner = drive.caller("owner");
    // A grant, unlike a link, comes back with its item.
    await owner.access.grant({
      path: "notes.txt",
      subject: { type: "user", id: "alice" },
      permission: "read",
    });
    const { trashId } = await owner.files.delete({ path: "notes.txt" });
    await owner.trash.restore({ id: trashId });
    await olderServer();
    await backfill();
    expect(await activity("owner", "notes.txt")).toEqual([
      { kind: "restored" },
      { kind: "trashed" },
      { kind: "access_added", subject: "alice", permission: "read" },
    ]);
  });

  test("a file deleted outside Nimbus gets no history and no identity", async () => {
    await drive.write("gone.txt");
    await drive
      .caller("owner")
      .shares.create({ path: "gone.txt", expiresAt: null, mode: "download" });
    await olderServer();
    await rm(drive.absolute("gone.txt"));
    expect(await backfill()).toMatchObject({
      kind: "finished",
      written: 0,
      skipped: { missing: 1 },
    });
    expect(count()).toBe(0);
    expect(
      drive.sqlite
        .query("SELECT count(*) AS n FROM nimbus_file_identity")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("runs once; a run again writes nothing twice", async () => {
    await drive.write("a.txt");
    await drive
      .caller("owner")
      .shares.create({ path: "a.txt", expiresAt: null, mode: "download" });
    await olderServer();
    expect(await backfill()).toMatchObject({ kind: "finished", written: 1 });
    expect(await backfill()).toEqual({ kind: "done-before" });
    // Even started over from the beginning, its events are already there.
    drive.sqlite.run(
      "UPDATE nimbus_activity_backfill SET finished_at = NULL, next_audit_id = 0",
    );
    expect(await backfill()).toMatchObject({ kind: "finished", written: 0 });
    expect(count()).toBe(1);
  });

  test("resumes after the batch where a stopped run ended, with the same cutoff", async () => {
    await drive.write("a.txt");
    const owner = drive.caller("owner");
    for (const id of ["alice", "bob", "carol"])
      await owner.access.grant({
        path: "a.txt",
        subject: { type: "user", id },
        permission: "read",
      });
    await olderServer();
    let batches = 0;
    expect(
      await backfill({ batchSize: 1, shouldStop: () => batches++ >= 1 }),
    ).toEqual({
      kind: "stopped",
    });
    expect(count()).toBe(1);
    // Recorded since the first run: the cutoff it claimed keeps this out of the next.
    await owner.access.revoke({
      path: "a.txt",
      id: (await drive.store.grantsForPath("a.txt"))[0]?.id ?? "",
    });
    await flushActivity();
    await flushAudit();
    expect(await backfill({ batchSize: 1 })).toMatchObject({
      kind: "finished",
      written: 2,
    });
    expect(
      (await activity("owner", "a.txt")).map((event) => event.kind),
    ).toEqual([
      "access_removed",
      "access_added",
      "access_added",
      "access_added",
    ]);
  });
});
