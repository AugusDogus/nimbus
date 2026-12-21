import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ActivityActor,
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
  const sharing = async (who: TestAccount, path: string) =>
    FilePanel.sharingOf(drive.store, await drive.access(who), path);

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
      { kind: "link_created", mode: "view", others: 0 },
      { kind: "access_added", subject: "bob", permission: "write" },
    ]);
  });

  test("a link whose mode the history does not know reads without one", async () => {
    await drive.write("team/plan.txt");
    FileActivityStore.write(drive.sqlite, [
      {
        path: "team/plan.txt",
        actor: ActivityActor.of({ id: "owner", name: "", email: "o@x.test" }),
        activity: { action: "link_removed", mode: null },
        at: Date.now(),
      },
    ]);
    expect(
      (await activity("owner", "team/plan.txt")).map((entry) => entry.event),
    ).toEqual([{ kind: "link_removed", mode: null, others: 0 }]);
  });

  test("a reader sees their own access, not who else has it or the links", async () => {
    await drive.write("team/plan.txt");
    await drive.grant("team", "alice", "read");
    await drive.share("team/plan.txt");
    expect(await sharing("alice", "team/plan.txt")).toEqual({
      kind: "viewer",
      permission: "read",
    });
  });

  test("a manager sees people with access, where it comes from, and their own links", async () => {
    await drive.write("team/plan.txt");
    await drive.grant("team", "alice", "read");
    await drive.grant("team/plan.txt", "bob", "write");
    // Alice's direct grant is weaker than the folder's, so the folder's is shown.
    await drive.grant("team/plan.txt", "alice", "read");
    const link = await drive.share("team/plan.txt");
    const seen = await sharing("owner", "team/plan.txt");
    if (seen.kind !== "manager") throw new Error("expected a manager view");
    expect(
      seen.people.map((person) => [person.name, person.permission, person.via]),
    ).toEqual([
      ["bob", "write", null],
      ["alice", "read", null],
    ]);
    expect(seen.links.map((entry) => entry.id)).toEqual([link]);
  });

  test("a manager sees links others made to the item, and who made them", async () => {
    await drive.write("team/plan.txt");
    await drive.grant("team", "carol", "admin");
    const link = await drive.share("team/plan.txt");
    await drive.share("team");
    const seen = await sharing("carol", "team/plan.txt");
    if (seen.kind !== "manager") throw new Error("expected a manager view");
    expect(seen.links.map((entry) => [entry.id, entry.madeBy])).toEqual([
      [link, "owner"],
    ]);
    const own = await sharing("owner", "team/plan.txt");
    if (own.kind !== "manager") throw new Error("expected a manager view");
    expect(own.links.map((entry) => entry.madeBy)).toEqual([null]);
  });

  test("a link's address shows only to who manages every item it opens, in trash too", async () => {
    await drive.write("team/plan.txt");
    await drive.write("private/notes.txt");
    await drive.grant("team", "carol", "admin");
    const link = await drive.share("private/notes.txt", "team/plan.txt");
    const seen = await sharing("carol", "team/plan.txt");
    if (seen.kind !== "manager") throw new Error("expected a manager view");
    expect(seen.links).toMatchObject([
      { id: link, kind: "partial", others: 1 },
    ]);
    expect(JSON.stringify(seen)).not.toContain("private");
    expect(seen.links[0]).not.toHaveProperty("token");
    const own = await sharing("owner", "team/plan.txt");
    if (own.kind !== "manager") throw new Error("expected a manager view");
    expect(own.links).toMatchObject([{ kind: "managed", token: link }]);
    // With its other item in trash, managing this one is still not enough.
    await drive.grant("private", "carol", "admin");
    expect(
      await sharing("carol", "team/plan.txt").then((view) =>
        view.kind === "manager" ? view.links[0]?.kind : view.kind,
      ),
    ).toBe("managed");
    await drive.caller("owner").files.delete({ path: "private" });
    const trashed = await sharing("carol", "team/plan.txt");
    if (trashed.kind !== "manager") throw new Error("expected a manager view");
    expect(trashed.links).toMatchObject([{ kind: "partial", others: 1 }]);
  });

  test("a folder manager sees grants from the folders they manage, not from those above", async () => {
    await drive.write("team/sub/x.txt");
    await drive.grant("team", "alice", "read");
    await drive.grant("team/sub", "carol", "admin");
    const seen = await sharing("carol", "team/sub/x.txt");
    if (seen.kind !== "manager") throw new Error("expected a manager view");
    expect(seen.people.map((person) => [person.name, person.via])).toEqual([
      ["carol", "sub"],
    ]);
    // The owner, a server administrator, sees the grant on team as well.
    const all = await sharing("owner", "team/sub/x.txt");
    if (all.kind !== "manager") throw new Error("expected a manager view");
    expect(all.people.map((person) => [person.name, person.via])).toEqual([
      ["carol", "sub"],
      ["alice", "team"],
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
