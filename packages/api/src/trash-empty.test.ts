import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appRouter } from "./routers";
import { createTestDriveStore } from "./testing";
import { forgetFileMutationsForTest } from "./file-mutations";

describe("emptying trash", () => {
  let root: string;
  let previousRoot: string | undefined;
  let memory: ReturnType<typeof createTestDriveStore>;
  const caller = (id = "user-1") =>
    appRouter.createCaller({
      headers: new Headers(),
      session: { user: { id } },
      sessionStillValid: async () => true,
      drive: memory.store,
      preferences: {
        getUserPreferences: async () => null,
        setUserPreferences: async (_id, value) => value,
      },
    });
  const ids = async (id = "user-1") =>
    (await caller(id).trash.list()).map((item) => item.id);
  beforeEach(async () => {
    previousRoot = process.env.NIMBUS_DATA_ROOT;
    root = await mkdtemp(path.join(os.tmpdir(), "nimbus-trash-"));
    process.env.NIMBUS_DATA_ROOT = root;
    memory = createTestDriveStore();
    await mkdir(path.join(root, "shared/folder"), { recursive: true });
    await writeFile(path.join(root, "shared/admin.txt"), "admin");
    await writeFile(path.join(root, "shared/reader.txt"), "reader");
    await writeFile(path.join(root, "shared/folder/inside.txt"), "inside");
    memory.grants.set("write", {
      id: "write",
      subject: { type: "user", id: "reader" },
      path: "shared",
      permission: "write",
    });
  });
  afterEach(async () => {
    forgetFileMutationsForTest(root);
    await rm(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
    else process.env.NIMBUS_DATA_ROOT = previousRoot;
  });

  it("lists each item as a folder or a file", async () => {
    await caller().files.delete({ path: "shared/folder" });
    await caller().files.delete({ path: "shared/admin.txt" });
    expect(
      (await caller().trash.list())
        .map(({ path, type }) => ({ path, type }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: "shared/admin.txt", type: "file" },
      { path: "shared/folder", type: "dir" },
    ]);
  });

  it("permanently deletes only the caller's items for ordinary users", async () => {
    await caller().files.delete({ path: "shared/admin.txt" });
    await caller("reader").files.delete({ path: "shared/reader.txt" });
    expect(
      await caller("reader").trash.empty({ ids: await ids("reader") }),
    ).toEqual({ deleted: 1 });
    expect(await caller("reader").trash.list()).toEqual([]);
    expect((await caller().trash.list()).map((item) => item.path)).toEqual([
      "shared/admin.txt",
    ]);
    expect(await readdir(path.join(root, ".nimbus/trash"))).toHaveLength(1);
  });

  it("permanently deletes everyone's items for administrators, including folders", async () => {
    await caller().files.delete({ path: "shared/folder" });
    await caller("reader").files.delete({ path: "shared/reader.txt" });
    expect(await caller().trash.empty({ ids: await ids() })).toEqual({
      deleted: 2,
    });
    expect(await caller().trash.list()).toEqual([]);
    expect(await readdir(path.join(root, ".nimbus/trash"))).toEqual([]);
    expect(await caller().trash.empty({ ids: [] })).toEqual({ deleted: 0 });
  });

  it("deletes only the items the caller was shown, never ones trashed since", async () => {
    await caller().files.delete({ path: "shared/admin.txt" });
    const shown = await ids();
    // Someone else trashes a folder after the list was loaded.
    await caller("reader").files.delete({ path: "shared/folder" });
    expect(await caller().trash.empty({ ids: shown })).toEqual({ deleted: 1 });
    expect((await caller().trash.list()).map((item) => item.path)).toEqual([
      "shared/folder",
    ]);
  });

  it("ignores ids of items the caller may not manage", async () => {
    await caller().files.delete({ path: "shared/admin.txt" });
    expect(await caller("reader").trash.empty({ ids: await ids() })).toEqual({
      deleted: 0,
    });
    expect(await caller().trash.list()).toHaveLength(1);
  });

  it("deletes several items at once, so their records are removed in shared commits", async () => {
    for (let index = 0; index < 40; index++)
      await writeFile(path.join(root, `shared/${index}.txt`), "x");
    for (let index = 0; index < 40; index++)
      await caller().files.delete({ path: `shared/${index}.txt` });
    const removeTrash = memory.store.removeTrash;
    let running = 0;
    let most = 0;
    memory.store.removeTrash = async (id) => {
      most = Math.max(most, ++running);
      await Bun.sleep(1);
      running--;
      return removeTrash(id);
    };
    expect(await caller().trash.empty({ ids: await ids() })).toEqual({
      deleted: 40,
    });
    expect(most).toBeGreaterThan(1);
    expect(await caller().trash.list()).toEqual([]);
  });

  it("stops at an item it cannot delete, says how many were deleted, and keeps the rest", async () => {
    for (let index = 0; index < 40; index++)
      await writeFile(path.join(root, `shared/${index}.txt`), "x");
    for (let index = 0; index < 40; index++)
      await caller().files.delete({ path: `shared/${index}.txt` });
    const all = await caller().trash.list();
    const broken = all[3];
    if (!broken) throw new Error("Nothing reached trash.");
    const removeTrash = memory.store.removeTrash;
    memory.store.removeTrash = async (id) => {
      if (id === broken.id) throw new Error("disk I/O error");
      return removeTrash(id);
    };
    const error = await caller()
      .trash.empty({ ids: all.map((item) => item.id) })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    const left = await caller().trash.list();
    expect(left.map((item) => item.id)).toContain(broken.id);
    expect(error).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: `Emptied ${all.length - left.length} of 40 trash items, then could not delete "${broken.path}". The remaining items are still in trash. Try again, and check the server log if it keeps failing.`,
    });
  });

  it("takes at most 5,000 ids per request", async () => {
    const ids = Array.from({ length: 5_001 }, () => crypto.randomUUID());
    await expect(caller().trash.empty({ ids })).rejects.toThrow();
    expect(await caller().trash.empty({ ids: ids.slice(1) })).toEqual({
      deleted: 0,
    });
  });
});
