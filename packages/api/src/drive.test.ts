import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appRouter } from "./routers";
import { crawlingSearchService, createTestDriveStore } from "./testing";
import { provideSearchService } from "./search-service";
import {
  flushAudit,
  resetAuditForTest,
  setAuditSink,
  type RecordedAuditEvent,
} from "./audit";
import { FileVersions } from "./file-versions";
import { FileListing } from "./file-listing";
import type { Share } from "./drive-store";

// bun-types declares asymmetric matchers as returning any; typing it unknown keeps any out of the assertions.
const anyString: unknown = expect.any(String);

describe("drive workflows", () => {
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
  beforeEach(async () => {
    previousRoot = process.env.NIMBUS_DATA_ROOT;
    root = await mkdtemp(path.join(os.tmpdir(), "nimbus-drive-"));
    process.env.NIMBUS_DATA_ROOT = root;
    provideSearchService(crawlingSearchService(root));
    memory = createTestDriveStore();
    await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "docs", "report.txt"), "report");
    await writeFile(path.join(root, "private.txt"), "private");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
    else process.env.NIMBUS_DATA_ROOT = previousRoot;
  });
  it("prevents all mutations of the drive root", async () => {
    await expect(caller().files.delete({ path: "" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller().files.rename({ path: ".", newName: "renamed" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller().files.move({ sourcePath: "", destinationPath: "docs" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await stat(root)).isDirectory()).toBe(true);
  });
  it("rejects reserved, blank, and traversal filenames", async () => {
    for (const name of [
      " ",
      ".nimbus",
      "../escape",
      "folder/file",
      "bad\0name",
    ])
      await expect(caller().files.createFolder({ name })).rejects.toMatchObject(
        { code: "BAD_REQUEST" },
      );
  });
  it("grants folder access without exposing siblings, and revokes cached access immediately", async () => {
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    expect(
      FileListing.entries(await caller("reader").files.list({})).map(
        (entry) => entry.name,
      ),
    ).toEqual(["docs"]);
    expect(
      FileListing.entries(
        await caller("reader").files.list({ path: "docs" }),
      )[0]?.name,
    ).toBe("report.txt");
    await expect(
      caller("reader").files.delete({ path: "docs/report.txt" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const [grant] = await caller().access.permissions({ path: "docs" });
    if (!grant) throw new Error("Expected a grant");
    await caller().access.revoke({ path: "docs", id: grant.id });
    await expect(
      caller("reader").files.list({ path: "docs" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("checks the folder after loading home protections in both listing modes", async () => {
    await mkdir(path.join(root, "other"));
    for (const includeStats of [false, true]) {
      const folder = includeStats ? "detailed" : "fast";
      const target = path.join(root, folder);
      await mkdir(target);
      memory.store.listHomeContainers = async () => {
        await rm(target, { recursive: true });
        await symlink(path.join(root, "other"), target);
        return [];
      };
      await expect(
        caller().files.list({ path: folder, includeStats }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });
  it("keeps fast and detailed listings consistent for grants and unsupported names", async () => {
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await writeFile(path.join(root, "docs", "bad\\name"), "hidden");
    await symlink(
      path.join(root, "private.txt"),
      path.join(root, "docs", "alias"),
    );
    const reader = caller("reader");
    for (const includeStats of [false, true]) {
      const top = FileListing.entries(
        await reader.files.list({ includeStats }),
      );
      expect(top.map((item) => item.name)).toEqual(["docs"]);
      const files = FileListing.entries(
        await reader.files.list({ path: "docs", includeStats }),
      );
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({
        path: "docs/report.txt",
        permission: "read",
        type: "file",
        size: includeStats ? 6 : null,
      });
    }
  });
  it("lists accounts only to callers who can manage sharing for the path", async () => {
    await expect(
      caller("reader").access.people({ path: "docs" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "admin",
    });
    expect(await caller("reader").access.people({ path: "docs" })).toEqual([
      { id: "user-1", name: "Owner", email: "owner@example.test" },
      { id: "reader", name: "Reader", email: "reader@example.test" },
    ]);
    await expect(
      caller("reader").access.people({ path: "private.txt" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("records who granted, revoked, shared, and trashed", async () => {
    resetAuditForTest();
    const events: RecordedAuditEvent[] = [];
    setAuditSink(async (batch) => void events.push(...batch));
    try {
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "read",
      });
      const [grant] = await caller().access.permissions({ path: "docs" });
      if (!grant) throw new Error("Expected a grant");
      await caller().access.revoke({ path: "docs", id: grant.id });
      await caller().shares.create({
        path: "docs",
        expiresAt: null,
        password: "test-password",
      });
      await caller().files.delete({ path: "private.txt" });
      await flushAudit();
      // toMatchObject accepts the unknown-typed matcher; every mapped event has exactly these keys.
      expect(
        events.map(({ action, actor, target }) => ({
          action,
          actor,
          target: target?.id,
        })),
      ).toMatchObject([
        {
          action: "grant.added",
          actor: { type: "user", id: "user-1", label: "owner@example.test" },
          target: "docs",
        },
        {
          action: "grant.removed",
          actor: { type: "user", id: "user-1", label: "owner@example.test" },
          target: "docs",
        },
        {
          action: "share.created",
          actor: { type: "user", id: "user-1", label: "owner@example.test" },
          target: anyString,
        },
        {
          action: "trash.moved",
          actor: { type: "user", id: "user-1", label: "owner@example.test" },
          target: "private.txt",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("test-password");
    } finally {
      resetAuditForTest();
    }
  });
  it("records link edits, file requests, version restores, and emptied trash", async () => {
    resetAuditForTest();
    const events: RecordedAuditEvent[] = [];
    setAuditSink(async (batch) => void events.push(...batch));
    try {
      await caller().shares.create({ path: "docs", expiresAt: null });
      const [share] = await caller().shares.list();
      if (!share) throw new Error("Expected a share");
      await caller().shares.update({
        id: share.id,
        expiresAt: null,
        maxDownloads: 3,
        mode: "view",
        password: { kind: "set", value: "link-password" },
      });
      await caller().fileRequests.create({
        path: "docs",
        note: null,
        expiresAt: null,
        maxFileBytes: null,
        maxFiles: null,
        maxTotalBytes: null,
        password: "request-password",
      });
      const [request] = await caller().fileRequests.list();
      if (!request) throw new Error("Expected a file request");
      await caller().fileRequests.update({
        id: request.id,
        note: "Forms",
        expiresAt: null,
        maxFileBytes: null,
        maxFiles: 2,
        maxTotalBytes: null,
        password: { kind: "keep" },
      });
      await caller().fileRequests.revoke({ id: request.id });
      await writeFile(path.join(root, "incoming.txt"), "second draft");
      await FileVersions.commitReplacement({
        drive: memory.store,
        dataRoot: root,
        path: "docs/report.txt",
        incoming: path.join(root, "incoming.txt"),
        archivedBy: "user-1",
      });
      const [version] = await caller().versions.list({
        path: "docs/report.txt",
      });
      if (!version) throw new Error("Expected a version");
      await caller().versions.restore({
        path: "docs/report.txt",
        id: version.id,
      });
      await caller().files.delete({ path: "private.txt" });
      await caller().trash.empty({
        ids: (await caller().trash.list()).map((item) => item.id),
      });
      await flushAudit();
      expect(
        events.map(({ action, target }) => ({
          action,
          target: target?.type ?? null,
        })),
      ).toEqual([
        { action: "share.created", target: "share" },
        { action: "share.updated", target: "share" },
        { action: "file_request.created", target: "file_request" },
        { action: "file_request.updated", target: "file_request" },
        { action: "file_request.revoked", target: "file_request" },
        { action: "version.restored", target: "path" },
        { action: "trash.moved", target: "path" },
        { action: "trash.purged", target: "path" },
        { action: "trash.emptied", target: null },
      ]);
      expect(JSON.stringify(events)).not.toContain("link-password");
      expect(JSON.stringify(events)).not.toContain("request-password");
    } finally {
      resetAuditForTest();
    }
  });
  it("resolves group permissions and removes access with membership", async () => {
    await caller().access.saveGroup({ name: "Team", memberIds: ["reader"] });
    const [group] = await caller().access.groups();
    if (!group) throw new Error("Expected a group");
    await caller().access.grant({
      path: "docs",
      subject: { type: "group", id: group.id },
      permission: "write",
    });
    await caller("reader").files.createFolder({ path: "docs", name: "notes" });
    await caller().access.saveGroup({ ...group, memberIds: [] });
    await expect(
      caller("reader").files.createFolder({ path: "docs", name: "private" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("trashes and restores content without overwriting existing files", async () => {
    await caller().files.delete({ path: "docs/report.txt" });
    const [item] = await caller().trash.list();
    if (!item) throw new Error("Expected a trash item");
    await writeFile(path.join(root, "docs/report.txt"), "replacement");
    await expect(caller().trash.restore({ id: item.id })).rejects.toMatchObject(
      { code: "CONFLICT" },
    );
    expect(await readFile(path.join(root, "docs/report.txt"), "utf8")).toBe(
      "replacement",
    );
    await rm(path.join(root, "docs/report.txt"));
    await caller().trash.restore({ id: item.id });
    expect(await readFile(path.join(root, "docs/report.txt"), "utf8")).toBe(
      "report",
    );
    expect(await caller().trash.list()).toEqual([]);
  });
  it("says to restore the parent folder first when an item's folder was deleted too", async () => {
    await caller().files.delete({ path: "docs/report.txt" });
    await caller().files.delete({ path: "docs" });
    const trashed = await caller().trash.list();
    const idOf = (original: string) => {
      const item = trashed.find((entry) => entry.path === original);
      if (!item) throw new Error(`Expected ${original} in trash`);
      return item.id;
    };
    const refused = {
      code: "BAD_REQUEST",
      message:
        "The folder this item was in, “docs”, no longer exists. The item is still in trash. Restore or recreate that folder, then restore this item.",
    };
    const report = idOf("docs/report.txt");
    await expect(caller().trash.restore({ id: report })).rejects.toMatchObject(
      refused,
    );
    await writeFile(path.join(root, "docs"), "now a file");
    await expect(caller().trash.restore({ id: report })).rejects.toMatchObject(
      refused,
    );
    await rm(path.join(root, "docs"));
    await caller().trash.restore({ id: idOf("docs") });
    await caller().trash.restore({ id: report });
    expect(await readFile(path.join(root, "docs/report.txt"), "utf8")).toBe(
      "report",
    );
  });
  it("leaves the account's own home folder out of what is shared with it", async () => {
    await mkdir(path.join(root, "users/reader/notes"), { recursive: true });
    await memory.store.createHome(
      { userId: "reader", path: "users/reader" },
      {
        id: "reader-home",
        path: "users/reader",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      },
    );
    expect(await caller("reader").catalog.shared()).toEqual([]);
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    expect(
      (await caller("reader").catalog.shared()).map((entry) => entry.path),
    ).toEqual(["docs"]);
  });
  it("names the account whose home holds each shared item, and no one for items outside every home", async () => {
    await mkdir(path.join(root, "users/owner/Photos"), { recursive: true });
    await memory.store.createHome(
      { userId: "user-1", path: "users/owner" },
      {
        id: "owner-home",
        path: "users/owner",
        subject: { type: "user", id: "user-1" },
        permission: "admin",
      },
    );
    for (const shared of ["users/owner/Photos", "docs"])
      await caller().access.grant({
        path: shared,
        subject: { type: "user", id: "reader" },
        permission: "read",
      });
    expect(
      (await caller("reader").catalog.shared())
        .map((entry) => [entry.path, entry.owner])
        .sort(),
    ).toEqual([
      ["docs", null],
      ["users/owner/Photos", "Owner"],
    ]);
  });
  it("tells a folder browsed only on the way to a deeper grant from one the caller may read", async () => {
    await caller().access.grant({
      path: "docs/report.txt",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    expect(
      await caller("reader").access.capabilities({ path: "docs" }),
    ).toMatchObject({ canRead: false, canWrite: false });
    expect(
      await caller("reader").access.capabilities({ path: "docs/report.txt" }),
    ).toMatchObject({ canRead: true, canWrite: false });
    expect(await caller().access.capabilities({ path: "docs" })).toMatchObject({
      canRead: true,
      canWrite: true,
    });
  });
  it("tells which folders above one the caller may write to, the drive root first", async () => {
    await caller().access.grant({
      path: "docs/report.txt",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    expect(
      (await caller("reader").access.capabilities({ path: "docs/report.txt" }))
        .ancestors,
    ).toEqual([
      { path: "", canWrite: false },
      { path: "docs", canWrite: false },
    ]);
    expect(
      (await caller().access.capabilities({ path: "docs/report.txt" }))
        .ancestors,
    ).toEqual([
      { path: "", canWrite: true },
      { path: "docs", canWrite: true },
    ]);
    expect(
      (await caller().access.capabilities({ path: "" })).ancestors,
    ).toEqual([]);
  });
  it("keeps links, direct grants, and stars on renamed items", async () => {
    const moved = await caller().shares.create({
      path: "docs/report.txt",
      expiresAt: null,
      password: "test-password",
    });
    const kept = await caller().shares.create({
      path: "private.txt",
      expiresAt: null,
    });
    await caller().access.grant({
      path: "docs/report.txt",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await caller().catalog.bookmark({ path: "docs/report.txt", starred: true });
    await caller().files.rename({
      path: "docs/report.txt",
      newName: "renamed.txt",
    });
    expect([
      ...((await memory.store.getShare(moved.token))?.targets ?? []),
    ]).toEqual(["docs/renamed.txt"]);
    expect([
      ...((await memory.store.getShare(kept.token))?.targets ?? []),
    ]).toEqual(["private.txt"]);
    expect(
      (await caller("reader").catalog.shared()).map((entry) => entry.path),
    ).toEqual(["docs/renamed.txt"]);
    expect(
      (await caller().catalog.bookmarks()).map((entry) => [
        entry.path,
        entry.starred,
      ]),
    ).toEqual([["docs/renamed.txt", true]]);
  });
  it("counts each open of a bookmarked item, but not starring it", async () => {
    await caller().catalog.bookmark({ path: "docs/report.txt" });
    await caller().catalog.bookmark({ path: "docs/report.txt" });
    const [opened] = await memory.store.listBookmarks("user-1");
    await Bun.sleep(2);
    await caller().catalog.bookmark({ path: "docs/report.txt", starred: true });
    expect(await memory.store.listBookmarks("user-1")).toEqual([
      {
        path: "docs/report.txt",
        starred: true,
        visits: 2,
        accessedAt: opened?.accessedAt ?? -1,
      },
    ]);
  });

  it("counts every one of many concurrent opens", async () => {
    // Reads that take a moment, as a busy database's do, so concurrent
    // opens overlap.
    const list = memory.store.listBookmarks;
    memory.store.listBookmarks = async (userId) => {
      const rows = await list(userId);
      await Bun.sleep(1);
      return rows;
    };
    await Promise.all(
      Array.from({ length: 10 }, () =>
        caller().catalog.bookmark({ path: "docs/report.txt" }),
      ),
    );
    expect(await memory.store.listBookmarks("user-1")).toMatchObject([
      { path: "docs/report.txt", visits: 10 },
    ]);
  });

  it("moves descendant grants with a folder while the destination's inherited access replaces the source's", async () => {
    await mkdir(path.join(root, "archive"));
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await mkdir(path.join(root, "docs", "team"));
    await caller().access.grant({
      path: "docs/team",
      subject: { type: "user", id: "reader" },
      permission: "write",
    });
    await caller().files.move({
      sourcePath: "docs/report.txt",
      destinationPath: "archive",
    });
    // Read access inherited from the source folder does not follow the file.
    await expect(
      caller("reader").files.list({ path: "archive" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await caller().files.move({
      sourcePath: "docs",
      destinationPath: "archive",
    });
    // Direct grants on the moved folder and its descendants travel with it.
    await caller("reader").files.createFolder({
      path: "archive/docs/team",
      name: "notes",
    });
    expect(
      FileListing.entries(
        await caller("reader").files.list({ path: "archive/docs" }),
      ).map((entry) => entry.name),
    ).toEqual(["team"]);
    expect(
      (await caller().access.permissions({ path: "archive/docs/team" })).map(
        (grant) => grant.permission,
      ),
    ).toEqual(["write"]);
    expect(await caller().access.permissions({ path: "docs" })).toEqual([]);
  });
  it("does not let records left at a vacant destination attach to arriving content", async () => {
    await caller().access.grant({
      path: "private.txt",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await rm(path.join(root, "private.txt")); // Deleted outside Nimbus, leaving a stale grant.
    await caller().files.move({
      sourcePath: "docs/report.txt",
      destinationPath: "",
    });
    await caller().files.rename({ path: "report.txt", newName: "private.txt" });
    expect(
      FileListing.entries(await caller("reader").files.list({ path: "" })),
    ).toEqual([]);
  });
  it("detaches sharing while an item is in trash and restores it with the item, except its links", async () => {
    const link = await caller().shares.create({
      path: "docs",
      expiresAt: null,
    });
    await caller().access.grant({
      path: "docs/report.txt",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await caller().catalog.bookmark({ path: "docs", starred: true });
    await caller().files.delete({ path: "docs" });
    expect(await memory.store.getShare(link.token)).toBeNull();
    expect(await caller("reader").catalog.shared()).toEqual([]);
    expect(await caller().catalog.bookmarks()).toEqual([]);
    const [item] = await caller().trash.list();
    if (!item) throw new Error("Expected a trash item");
    expect(JSON.stringify(item)).not.toContain(link.token);
    await caller().trash.restore({ id: item.id });
    expect(await memory.store.getShare(link.token)).toBeNull();
    expect(await memory.store.wasShareRevoked(link.token)).toBe(true);
    expect(
      (await caller("reader").catalog.shared()).map((entry) => entry.path),
    ).toEqual(["docs/report.txt"]);
    expect(
      (await caller().catalog.bookmarks()).map((entry) => entry.path),
    ).toEqual(["docs"]);
  });
  it("discards detached sharing when trash is permanently deleted", async () => {
    const link = await caller().shares.create({
      path: "private.txt",
      expiresAt: null,
    });
    await caller().files.delete({ path: "private.txt" });
    const [item] = await caller().trash.list();
    if (!item) throw new Error("Expected a trash item");
    await caller().trash.purge({ id: item.id });
    await writeFile(path.join(root, "private.txt"), "new content");
    expect(await memory.store.getShare(link.token)).toBeNull();
  });
  it("searches under a folder the caller may not read without looking at it", async () => {
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    await mkdir(path.join(root, "vault"));
    await symlink(root, path.join(root, "vault", "link"));
    // A name that starts with two dots is a name, not a way out of the drive.
    await mkdir(path.join(root, "..vault"));
    await symlink(root, path.join(root, "..vault", "link"));
    for (const folder of [
      "vault/link/inner",
      "vault/missing",
      "nowhere",
      "..vault/link/inner",
    ])
      expect(
        await caller("reader").catalog.search({
          query: "report",
          path: folder,
        }),
      ).toMatchObject({ entries: [], total: 0 });
    // The owner still gets the usual answer for a symlink in the path.
    await expect(
      caller().catalog.search({ query: "report", path: "vault/link/inner" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("checks who may manage an item's links before looking at its path on disk", async () => {
    await mkdir(path.join(root, "vault"));
    await symlink(root, path.join(root, "vault", "link"));
    const refusals = await Promise.all(
      ["vault/link/inner", "vault/missing"].map((item) =>
        caller("reader")
          .shares.forItem({ path: item })
          .then(
            () => null,
            (error: unknown) =>
              error instanceof Error ? error.message : String(error),
          ),
      ),
    );
    // A symbolic link outside the reader's reach answers like any other path there.
    expect(refusals[0]).not.toBeNull();
    expect(refusals[0]).toBe(refusals[1]);
    await expect(
      caller().shares.forItem({ path: "vault/link/inner" }),
    ).rejects.toThrow("symbolic link");
  });
  it("searches only accessible files and keeps password hashes out of API responses", async () => {
    await caller().access.grant({
      path: "docs",
      subject: { type: "user", id: "reader" },
      permission: "read",
    });
    expect(
      (
        await caller("reader").catalog.search({ query: ".txt", path: "" })
      ).entries.map((entry) => entry.name),
    ).toEqual(["report.txt"]);
    await caller().shares.create({
      path: "docs",
      expiresAt: null,
      password: "test-password",
    });
    expect(await caller().shares.list()).toMatchObject([
      { passwordProtected: true },
    ]);
    expect(JSON.stringify(await caller().shares.list())).not.toContain(
      "passwordHash",
    );
    await expect(
      caller("reader").shares.create({ path: "docs", expiresAt: null }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  describe("links to several items", () => {
    it("one link opens several items and is listed with each of them", async () => {
      const { token } = await caller().shares.createForItems({
        paths: ["private.txt", "docs"],
        expiresAt: null,
        mode: "view",
      });
      const link = await memory.store.getShare(token);
      expect([...(link?.targets ?? [])]).toEqual(["docs", "private.txt"]);
      expect(link).toMatchObject({ mode: "view", maxDownloads: null });
      const [listed] = await caller().shares.forItem({ path: "private.txt" });
      expect(listed).toMatchObject({ targets: ["docs", "private.txt"] });
      const [again] = await caller().shares.forItem({ path: "docs" });
      expect(again?.id).toBe(listed?.id);
    });
    it("refuses an empty, repeated or nested set of items, or one the caller cannot share", async () => {
      const create = (paths: [string, ...string[]], id = "user-1") =>
        caller(id).shares.createForItems({ paths, expiresAt: null });
      await expect(create(["docs", "docs"])).rejects.toThrow(
        '"docs" is listed more than once.',
      );
      await expect(create(["docs", "docs/report.txt"])).rejects.toThrow(
        '"docs/report.txt" is inside "docs"',
      );
      await expect(create(["docs", "./docs/"])).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(create(["docs", "missing.txt"])).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        caller().shares.createForItems({
          // @ts-expect-error The contract refuses an empty set before any check.
          paths: [],
          expiresAt: null,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
      await expect(
        create(["docs", "private.txt"], "reader"),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await memory.store.listShares("reader")).toEqual([]);
      expect(await memory.store.listShares("user-1")).toEqual([]);
    });
    it("a link to several items is managed only by someone who manages all of them", async () => {
      const { token } = await caller().shares.createForItems({
        paths: ["docs", "private.txt"],
        expiresAt: null,
      });
      const link = await memory.store.getShare(token);
      if (!link) throw new Error("Expected the link to several items");
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
      await expect(
        caller("reader").shares.update({
          id: link.id,
          expiresAt: null,
          maxDownloads: 5,
          mode: "view",
          password: { kind: "keep" },
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller("reader").shares.revoke({ id: link.id }),
      ).rejects.toThrow("The link is unchanged.");
      expect(await memory.store.getShare(token)).not.toBeNull();
      await caller().shares.revoke({ id: link.id });
      expect(await memory.store.getShare(token)).toBeNull();
    });
    const shareDocsWithReader = async () => {
      const { token } = await caller().shares.createForItems({
        paths: ["docs", "private.txt"],
        expiresAt: null,
      });
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
      const link = await memory.store.getShare(token);
      if (!link) throw new Error("Expected the link to several items");
      return { token, id: link.id };
    };
    it("someone who manages only some of a link's items sees how many others it opens, not its address or their names", async () => {
      const { token, id } = await shareDocsWithReader();
      const links = await caller("reader").shares.forItem({ path: "docs" });
      // Only how many others, and what they may do: nothing of the link's settings.
      expect(links).toEqual([
        { kind: "partial", id, others: 1, creator: { kind: "someone" } },
      ]);
      expect(JSON.stringify(links)).not.toContain(token);
      expect(JSON.stringify(links)).not.toContain("private");
      const [own] = await caller().shares.forItem({ path: "docs" });
      expect(own).toMatchObject({
        kind: "managed",
        token,
        targets: ["docs", "private.txt"],
      });
    });
    it("someone who manages only some of a link's items can remove those items from it, and nothing else", async () => {
      const { token, id } = await shareDocsWithReader();
      await caller("reader").shares.removeItems({ id });
      expect([
        ...((await memory.store.getShare(token))?.targets ?? []),
      ]).toEqual(["private.txt"]);
      await expect(caller("reader").shares.removeItems({ id })).rejects.toThrow(
        "The link is unchanged.",
      );
      await caller().shares.removeItems({ id });
      // Its last item removed, the link is deleted.
      expect(await memory.store.getShare(token)).toBeNull();
      expect(await memory.store.wasShareRevoked(token)).toBe(false);
    });
    it("removing the items one manages takes out exactly the stored members they manage, nested ones too", async () => {
      await writeFile(path.join(root, "other.txt"), "other");
      const { token } = await caller().shares.createForItems({
        paths: ["docs", "other.txt", "private.txt"],
        expiresAt: null,
      });
      const link = await memory.store.getShare(token);
      if (!link) throw new Error("Expected the link to several items");
      await caller().files.move({
        sourcePath: "private.txt",
        destinationPath: "docs",
      });
      expect((await memory.store.shareSnapshot(link.id))?.members).toEqual([
        "docs",
        "docs/private.txt",
        "other.txt",
      ]);
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
      await caller("reader").shares.removeItems({ id: link.id });
      expect((await memory.store.shareSnapshot(link.id))?.members).toEqual([
        "other.txt",
      ]);
      expect([
        ...((await memory.store.getShare(token))?.targets ?? []),
      ]).toEqual(["other.txt"]);
    });
    it("a link that changes between its check and the write is refused, asking to try again", async () => {
      const { id } = await shareDocsWithReader();
      const racing = (write: () => Promise<unknown>) =>
        appRouter.createCaller({
          headers: new Headers(),
          session: { user: { id: "user-1" } },
          sessionStillValid: async () => true,
          drive: {
            ...memory.store,
            // Access moves on while the link is checked.
            async grantsForUser(userId: string) {
              await write();
              return memory.store.grantsForUser(userId);
            },
          },
          preferences: {
            getUserPreferences: async () => null,
            setUserPreferences: async (_id, value) => value,
          },
        });
      const moved = racing(() => memory.store.accessEpoch());
      const tryAgain: unknown = expect.stringContaining("Try again.");
      const changed = { code: "CONFLICT", message: tryAgain };
      await expect(
        moved.shares.update({
          id,
          expiresAt: null,
          maxDownloads: 1,
          mode: "view",
          password: { kind: "keep" },
        }),
      ).rejects.toMatchObject(changed);
      await expect(moved.shares.removeItems({ id })).rejects.toMatchObject(
        changed,
      );
      expect(await memory.store.shareById(id)).toMatchObject({
        maxDownloads: null,
        targets: ["docs", "private.txt"],
      });
    });
    it("trashing an item removes it from every link for good, and the link goes with its last item", async () => {
      resetAuditForTest();
      const events: RecordedAuditEvent[] = [];
      setAuditSink(async (batch) => void events.push(...batch));
      try {
        const { token } = await shareDocsWithReader();
        await caller().files.delete({ path: "private.txt" });
        expect([
          ...((await memory.store.getShare(token))?.targets ?? []),
        ]).toEqual(["docs"]);
        // What is left the reader manages whole.
        expect(
          await caller("reader").shares.forItem({ path: "docs" }),
        ).toMatchObject([{ kind: "managed", targets: ["docs"] }]);
        const restore = async (path: string) => {
          const item = (await caller().trash.list()).find(
            (entry) => entry.path === path,
          );
          if (!item) throw new Error(`Expected ${path} in trash`);
          await caller().trash.restore({ id: item.id });
        };
        await restore("private.txt");
        expect([
          ...((await memory.store.getShare(token))?.targets ?? []),
        ]).toEqual(["docs"]);
        await caller().files.delete({ path: "docs" });
        expect(await memory.store.getShare(token)).toBeNull();
        expect(await memory.store.wasShareRevoked(token)).toBe(true);
        await restore("docs");
        expect(await memory.store.getShare(token)).toBeNull();
        await flushAudit();
        expect(
          events
            .filter((event) => event.action.startsWith("share."))
            .map(({ action, actor, details }) => ({ action, actor, details })),
        ).toMatchObject([
          { action: "share.created" },
          {
            action: "share.items_removed",
            actor: { type: "system" },
            details: { items: 1, deleted: false, reason: "trashed" },
          },
          {
            action: "share.revoked",
            actor: { type: "system" },
            details: { reason: "trashed" },
          },
        ]);
      } finally {
        resetAuditForTest();
      }
    });
    it("a link is not created when its creator's access changes after it was checked", async () => {
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
      let epoch = 1;
      const created: number[] = [];
      const drive = {
        ...memory.store,
        accessEpoch: async () => epoch,
        // Checked for each item before the link is recorded: the grant goes meanwhile.
        async listHomeContainers() {
          for (const grant of await memory.store.grantsForPath("docs"))
            await memory.store.removeGrant(grant.id);
          epoch++;
          return memory.store.listHomeContainers();
        },
        async createShare(share: Share, checkedAt?: number) {
          if (checkedAt !== undefined) created.push(checkedAt);
          return checkedAt === epoch && memory.store.createShare(share);
        },
      };
      const racing = appRouter.createCaller({
        headers: new Headers(),
        session: { user: { id: "reader" } },
        sessionStillValid: async () => true,
        drive,
        preferences: {
          getUserPreferences: async () => null,
          setUserPreferences: async (_id, value) => value,
        },
      });
      await expect(
        racing.shares.create({ path: "docs", expiresAt: null }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(created).toEqual([1]);
      expect(await memory.store.listShares("reader")).toEqual([]);
    });
    it("a link's creator sees only the items they can still open, and can still turn it off", async () => {
      for (const path of ["docs", "private.txt"])
        await caller().access.grant({
          path,
          subject: { type: "user", id: "reader" },
          permission: "admin",
        });
      const { token } = await caller("reader").shares.createForItems({
        paths: ["docs", "private.txt"],
        expiresAt: null,
      });
      for (const grant of await memory.store.grantsForPath("private.txt"))
        await memory.store.removeGrant(grant.id);
      const links = await caller("reader").shares.list();
      const [listed] = links;
      expect(links).toEqual([{ kind: "partial", id: listed?.id, items: 2 }]);
      expect(JSON.stringify(links)).not.toContain(token);
      expect(JSON.stringify(links)).not.toContain("private");
      const [link] = links;
      if (!link) throw new Error("Expected the reader's link");
      await caller("reader").shares.revoke({ id: link.id });
      expect(await memory.store.getShare(token)).toBeNull();
    });
  });

  describe("links made by others", () => {
    const makeManager = () =>
      caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "admin",
      });
    it("an item's links show to whoever manages its sharing, with who made each", async () => {
      await caller().shares.create({
        path: "docs",
        expiresAt: null,
        password: "test-password",
      });
      await caller().shares.create({ path: "private.txt", expiresAt: null });
      await makeManager();
      await caller("reader").shares.create({
        path: "docs",
        expiresAt: null,
        mode: "view",
      });
      const links = await caller("reader").shares.forItem({ path: "docs" });
      expect(
        links
          .flatMap((link) =>
            link.kind === "managed"
              ? [
                  {
                    creator: link.creator,
                    mode: link.mode,
                    passwordProtected: link.passwordProtected,
                  },
                ]
              : [],
          )
          .sort((a, b) => a.creator.kind.localeCompare(b.creator.kind)),
      ).toEqual([
        {
          creator: { kind: "person", name: "Owner" },
          mode: "download",
          passwordProtected: true,
        },
        { creator: { kind: "you" }, mode: "view", passwordProtected: false },
      ]);
      expect(JSON.stringify(links)).not.toContain("passwordHash");
    });
    it("an item's links stay hidden from someone who cannot manage its sharing", async () => {
      await caller().shares.create({ path: "docs", expiresAt: null });
      await caller().access.grant({
        path: "docs",
        subject: { type: "user", id: "reader" },
        permission: "write",
      });
      await expect(
        caller("reader").shares.forItem({ path: "docs" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
    const settings = {
      expiresAt: null,
      maxDownloads: 5,
      mode: "view" as const,
      password: { kind: "keep" as const },
    };
    it("whoever manages an item's sharing can edit and turn off a link someone else made to it", async () => {
      const { token } = await caller().shares.create({
        path: "docs",
        expiresAt: null,
      });
      await makeManager();
      const [link] = await caller("reader").shares.forItem({ path: "docs" });
      if (!link) throw new Error("Expected the owner's link");
      expect(
        await caller("reader").shares.update({ id: link.id, ...settings }),
      ).toMatchObject({ maxDownloads: 5, mode: "view", createdBy: "user-1" });
      await caller("reader").shares.revoke({ id: link.id });
      expect(await memory.store.getShare(token)).toBeNull();
      expect(await memory.store.wasShareRevoked(token)).toBe(true);
    });
    it("someone without Admin on a link's item can neither edit nor turn off another's link", async () => {
      const { token } = await caller().shares.create({
        path: "private.txt",
        expiresAt: null,
      });
      // Admin elsewhere is not enough.
      await makeManager();
      const [link] = await caller().shares.list();
      if (!link) throw new Error("Expected the owner's link");
      await expect(
        caller("reader").shares.update({ id: link.id, ...settings }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller("reader").shares.revoke({ id: link.id }),
      ).rejects.toThrow("The link is unchanged.");
      expect(await memory.store.getShare(token)).toMatchObject({
        maxDownloads: null,
        mode: "download",
      });
    });
    /** The reader, whose Admin on docs ends as soon as the link they act on is first read. */
    const losingAdmin = () => {
      const drive = {
        ...memory.store,
        async shareSnapshot(id: string) {
          const read = await memory.store.shareSnapshot(id);
          for (const grant of await memory.store.grantsForPath("docs"))
            await memory.store.removeGrant(grant.id);
          return read;
        },
      };
      return appRouter.createCaller({
        headers: new Headers(),
        session: { user: { id: "reader" } },
        sessionStillValid: async () => true,
        drive,
        preferences: {
          getUserPreferences: async () => null,
          setUserPreferences: async (_id, value) => value,
        },
      });
    };
    it("Admin lost after a link is first read stops its edit and its turning off", async () => {
      const { token } = await caller().shares.create({
        path: "docs",
        expiresAt: null,
      });
      await makeManager();
      const [link] = await caller().shares.list();
      if (!link) throw new Error("Expected the owner's link");
      await expect(
        losingAdmin().shares.update({ id: link.id, ...settings }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await makeManager();
      await expect(
        losingAdmin().shares.revoke({ id: link.id }),
      ).rejects.toThrow("The link is unchanged.");
      expect(await memory.store.getShare(token)).toMatchObject({
        maxDownloads: null,
        mode: "download",
      });
    });
    it("a link whose item moves after it is first read is not changed", async () => {
      const { token } = await caller().shares.create({
        path: "docs",
        expiresAt: null,
      });
      const [link] = await caller().shares.list();
      if (!link) throw new Error("Expected the owner's link");
      const moving = appRouter.createCaller({
        headers: new Headers(),
        session: { user: { id: "user-1" } },
        sessionStillValid: async () => true,
        drive: {
          ...memory.store,
          async shareSnapshot(id: string) {
            const read = await memory.store.shareSnapshot(id);
            if (read?.share.targets[0] === "docs")
              await caller().files.rename({ path: "docs", newName: "moved" });
            return read;
          },
        },
        preferences: {
          getUserPreferences: async () => null,
          setUserPreferences: async (_id, value) => value,
        },
      });
      await expect(
        moving.shares.update({ id: link.id, ...settings }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await memory.store.getShare(token)).toMatchObject({
        targets: ["moved"],
        maxDownloads: null,
      });
    });
    it("keeping a link's password keeps the one it has when saved, not the one first read", async () => {
      const { token } = await caller().shares.create({
        path: "docs",
        expiresAt: null,
      });
      const [link] = await caller().shares.list();
      if (!link) throw new Error("Expected the owner's link");
      let reads = 0;
      const staleRead = appRouter.createCaller({
        headers: new Headers(),
        session: { user: { id: "user-1" } },
        sessionStillValid: async () => true,
        drive: {
          ...memory.store,
          // Another writer sets a password after each time this edit reads the link.
          async shareSnapshot(id: string) {
            const read = await memory.store.shareSnapshot(id);
            const stored = [...memory.shares.values()].find(
              (entry) => entry.id === id,
            );
            if (stored) stored.passwordHash = `newer-hash-${++reads}`;
            return read;
          },
        },
        preferences: {
          getUserPreferences: async () => null,
          setUserPreferences: async (_id, value) => value,
        },
      });
      await staleRead.shares.update({ id: link.id, ...settings });
      expect(await memory.store.getShare(token)).toMatchObject({
        passwordHash: `newer-hash-${reads}`,
        maxDownloads: 5,
      });
    });
    it("a link's creator who lost Admin on its item can still turn it off, but not edit it", async () => {
      await makeManager();
      const { token } = await caller("reader").shares.create({
        path: "docs",
        expiresAt: null,
      });
      const [link] = await caller("reader").shares.list();
      if (!link) throw new Error("Expected the reader's link");
      for (const grant of await memory.store.grantsForPath("docs"))
        await memory.store.removeGrant(grant.id);
      await expect(
        caller("reader").shares.update({ id: link.id, ...settings }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await caller("reader").shares.revoke({ id: link.id });
      expect(await memory.store.getShare(token)).toBeNull();
    });
  });
});
