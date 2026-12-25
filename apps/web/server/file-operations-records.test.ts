import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdir, readFile } from "node:fs/promises";
import { moveItem, restoreItem, trashItem } from "@nimbus/api/file-operations";
import { openTestDrive, type TestDrive } from "./drive-testing";

/** Sharing records through moves, trash and restore, on the real SQLite store. */
describe("sharing records through file operations", () => {
  let drive: TestDrive;
  beforeEach(async () => {
    drive = await openTestDrive();
  });
  afterEach(async () => {
    await drive.close();
  });

  test("a move over a file that fails keeps the moved file's sharing", async () => {
    await drive.write("src.txt", "incoming");
    await drive.write("dst.txt", "previous");
    await drive.grant("src.txt", "carol", "read");
    const link = await drive.share("src.txt");
    // Saving the replaced content as a version fails, so the move fails.
    const versions = drive.absolute(".nimbus/versions");
    await mkdir(versions, { recursive: true });
    await chmod(versions, 0o500);
    try {
      await expect(
        moveItem(
          drive.store,
          await drive.access("owner"),
          "src.txt",
          "dst.txt",
          { existing: "replace" },
        ),
      ).rejects.toThrow();
    } finally {
      await chmod(versions, 0o700);
    }
    expect(await readFile(drive.absolute("src.txt"), "utf8")).toBe("incoming");
    expect(await readFile(drive.absolute("dst.txt"), "utf8")).toBe("previous");
    expect((await drive.access("carol")).can("src.txt", "read")).toBe(true);
    expect(await drive.store.getShare(link)).not.toBeNull();
  });

  test("a move over a folder that fails gives the folder back with its links and grants", async () => {
    await drive.write("src/new.txt", "incoming");
    await drive.write("dst/old.txt", "previous");
    await drive.grant("dst", "carol", "read");
    const link = await drive.share("dst");
    const failing = {
      ...drive.store,
      movePath: async () => {
        throw new Error("disk I/O error");
      },
    };
    const owner = await drive.access("owner");
    await expect(
      moveItem(failing, owner, "src", "dst", { existing: "replace" }),
    ).rejects.toThrow("disk I/O error");
    expect(await readFile(drive.absolute("src/new.txt"), "utf8")).toBe(
      "incoming",
    );
    expect(await readFile(drive.absolute("dst/old.txt"), "utf8")).toBe(
      "previous",
    );
    expect((await drive.access("carol")).can("dst", "read")).toBe(true);
    expect(await drive.store.getShare(link)).not.toBeNull();
    expect(await drive.store.wasShareRevoked(link)).toBe(false);
    expect(await drive.store.listTrash(null)).toEqual([]);
    expect(await drive.store.listPendingChanges()).toEqual([]);
    // Trash that someone restores later still never returns to its links.
    const { trashId } = await trashItem(drive.store, owner, "dst");
    await restoreItem(drive.store, owner, trashId);
    expect(await drive.store.getShare(link)).toBeNull();
  });

  test("someone who deleted an item shared directly with them can restore it", async () => {
    await drive.write("alice/report.docx", "report");
    await drive.grant("alice", "alice", "admin");
    await drive.grant("alice/report.docx", "bob", "write");
    const bob = drive.caller("bob");
    const { trashId } = await bob.files.delete({ path: "alice/report.docx" });
    expect((await bob.trash.list()).map((item) => item.id)).toEqual([trashId]);
    await bob.trash.restore({ id: trashId });
    expect(await readFile(drive.absolute("alice/report.docx"), "utf8")).toBe(
      "report",
    );
    expect((await drive.access("bob")).can("alice/report.docx", "write")).toBe(
      true,
    );
    // Restoring needs the access the deleter had: Carol, with none, still cannot.
    const { trashId: again } = await bob.files.delete({
      path: "alice/report.docx",
    });
    await drive.sqlite.run("UPDATE nimbus_trash SET deleted_by = 'carol'");
    await expect(
      drive.caller("carol").trash.restore({ id: again }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("a group member who deleted an item shared with the group can restore it", async () => {
    await drive.write("team/plan.txt", "plan");
    await drive.store.saveGroup({
      id: "team",
      name: "Team",
      memberIds: ["bob"],
    });
    await drive.store.saveGrant({
      id: "team-grant",
      path: "team/plan.txt",
      subject: { type: "group", id: "team" },
      permission: "write",
    });
    const bob = drive.caller("bob");
    const { trashId } = await bob.files.delete({ path: "team/plan.txt" });
    await bob.trash.restore({ id: trashId });
    expect((await drive.access("bob")).can("team/plan.txt", "write")).toBe(
      true,
    );
  });

  test("pipes, sockets and devices are refused, and copying one never blocks", async () => {
    const made = Bun.spawnSync(["mkfifo", drive.absolute("pipe")]);
    expect(made.exitCode).toBe(0);
    await mkdir(drive.absolute("into"));
    const owner = drive.caller("owner");
    const refused = { code: "FORBIDDEN" };
    const settled = <T>(work: Promise<T>) =>
      Promise.race([
        work.then(
          () => "resolved",
          (error: unknown) => error,
        ),
        Bun.sleep(2000).then(() => "still blocked after 2 s"),
      ]);
    expect(
      await settled(
        owner.files.copy({ sourcePath: "pipe", destinationPath: "into" }),
      ),
    ).toMatchObject(refused);
    expect(
      await settled(
        owner.files.move({ sourcePath: "pipe", destinationPath: "into" }),
      ),
    ).toMatchObject(refused);
    expect(await settled(owner.files.delete({ path: "pipe" }))).toMatchObject(
      refused,
    );
    expect(await settled(owner.versions.list({ path: "pipe" }))).toMatchObject(
      refused,
    );
  });

  test("moving one hard link of a file onto another is refused and keeps both names' sharing", async () => {
    await drive.write("one.txt", "shared bytes");
    await link(drive.absolute("one.txt"), drive.absolute("two.txt"));
    await drive.grant("one.txt", "carol", "read");
    await expect(
      moveItem(drive.store, await drive.access("owner"), "one.txt", "two.txt", {
        existing: "replace",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(drive.absolute("one.txt"), "utf8")).toBe(
      "shared bytes",
    );
    expect((await drive.access("carol")).can("one.txt", "read")).toBe(true);
  });

  test("a move over a file that succeeds drops the moved file's sharing", async () => {
    await drive.write("src.txt", "incoming");
    await drive.write("dst.txt", "previous");
    await drive.grant("src.txt", "carol", "read");
    await drive.grant("dst.txt", "bob", "read");
    await moveItem(
      drive.store,
      await drive.access("owner"),
      "src.txt",
      "dst.txt",
      { existing: "replace" },
    );
    expect(await readFile(drive.absolute("dst.txt"), "utf8")).toBe("incoming");
    // The destination keeps its own sharing, as a save-by-replace editor expects.
    expect((await drive.access("bob")).can("dst.txt", "read")).toBe(true);
    expect((await drive.access("carol")).can("dst.txt", "read")).toBe(false);
    expect(await drive.store.grantsForPath("src.txt")).toEqual([]);
  });
});
