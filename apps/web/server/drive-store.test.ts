import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { Database as SQLite } from "bun:sqlite";
import type { DriveStore } from "@nimbus/api/drive-store";
import { linkTargets } from "@nimbus/api/testing";
import { createDriveStore } from "./drive-store";
import type { Database } from "./db/connection";
import { createTestDatabase } from "./db/testing";

let client: SQLite;
let database: Database;
let store: DriveStore;

beforeEach(() => {
  const opened = createTestDatabase();
  client = opened.sqlite;
  client.run(
    "INSERT INTO user (id, name, email, role) VALUES ('owner', 'Owner', 'owner@example.test', 'admin'), ('reader', 'Reader', 'reader@example.test', 'user')",
  );
  database = opened.db;
  store = createDriveStore(opened.db);
});
afterEach(() => {
  client.close();
});

const share = (id: string, ...paths: [string, ...string[]]) => ({
  id,
  token: `token-${id}`,
  targets: linkTargets(...paths),
  createdBy: "owner",
  createdAt: 1,
  expiresAt: null,
  passwordHash: null,
  downloadCount: 0,
  maxDownloads: null,
  mode: "download" as const,
});
/** The link `id` as checked now, for a write. */
const checked = async (id: string) => {
  const read = await store.shareSnapshot(id);
  if (!read) throw new Error(`Expected the link ${id}`);
  return {
    id,
    createdBy: read.share.createdBy,
    members: read.members,
    accessEpoch: read.accessEpoch,
  };
};
const grant = (id: string, path: string) => ({
  id,
  path,
  subject: { type: "user" as const, id: "reader" },
  permission: "read" as const,
});
const paths = async () => ({
  grants: (await store.grantsForUser("reader")).map((row) => row.path).sort(),
  shares: (await store.listShares("owner"))
    .flatMap((row) => row.targets)
    .sort(),
  bookmarks: (await store.listBookmarks("reader"))
    .map((row) => row.path)
    .sort(),
});

test("movePath rewrites records at and under the source, treating SQL wildcards and sibling prefixes literally", async () => {
  for (const [index, path] of [
    "a_%",
    "a_%/child 😀/x",
    "a_%b",
    "aX%",
    "other",
  ].entries()) {
    await store.saveGrant(grant(`g${index}`, path));
    await store.createShare(share(`s${index}`, path));
    await store.saveBookmark("reader", {
      path,
      starred: true,
      accessedAt: 1,
      visits: 1,
    });
  }
  await store.movePath("a_%", "moved/😀 b");
  const expected = [
    "aX%",
    "a_%b",
    "moved/😀 b",
    "moved/😀 b/child 😀/x",
    "other",
  ];
  expect(await paths()).toEqual({
    grants: expected,
    shares: expected,
    bookmarks: expected,
  });
});

test("movePath drops records left at the vacant destination instead of attaching them to arriving content", async () => {
  await store.saveGrant(grant("stale", "target"));
  await store.saveGrant(grant("stale-child", "target/old"));
  await store.createShare(share("stale", "target"));
  await store.saveBookmark("reader", {
    path: "target",
    starred: true,
    accessedAt: 1,
    visits: 1,
  });
  await store.saveGrant(grant("moving", "source"));
  await store.movePath("source", "target");
  expect((await store.grantsForUser("reader")).map((row) => row.id)).toEqual([
    "moving",
  ]);
  expect(await store.listShares("owner")).toEqual([]);
  expect(await store.listBookmarks("reader")).toEqual([]);
});

test("trash detaches records, hides them from listings, and restores them with the item, except links", async () => {
  await store.saveGrant(grant("inside", "docs/report.txt"));
  await store.saveGrant(grant("outside", "docs-old"));
  await store.createShare({
    ...share("inside", "docs"),
    passwordHash: "secret-hash",
  });
  await store.saveBookmark("reader", {
    path: "docs",
    starred: true,
    accessedAt: 5,
    visits: 1,
  });
  const item = {
    id: "trash-1",
    path: "docs",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  };
  expect(await store.addTrash(item)).toMatchObject([
    { kind: "deleted", share: { id: "inside" }, removed: ["docs"] },
  ]);
  expect(await paths()).toEqual({
    grants: ["docs-old"],
    shares: [],
    bookmarks: [],
  });
  expect(await store.getShare("token-inside")).toBeNull();
  expect(await store.wasShareRevoked("token-inside")).toBe(true);
  expect(await store.listTrash(null)).toEqual([item]);
  expect(await store.getTrash("trash-1")).toEqual(item);
  // A grant created at the vacant path while the item was in trash must not survive restoration.
  await store.saveGrant({ ...grant("intruder", "docs"), permission: "admin" });
  await store.restoreTrash("trash-1", "restore");
  expect(await store.listTrash(null)).toEqual([]);
  expect(await paths()).toEqual({
    grants: ["docs-old", "docs/report.txt"],
    shares: [],
    bookmarks: ["docs"],
  });
  expect(await store.getShare("token-inside")).toBeNull();
  expect(await store.listBookmarks("reader")).toMatchObject([
    { path: "docs", starred: true, accessedAt: 5, visits: 1 },
  ]);
});

test("restoring skips records whose account or group was removed while the item was in trash", async () => {
  client.run(
    "INSERT INTO user (id, name, email) VALUES ('gone', 'Gone', 'gone@example.test')",
  );
  await store.saveGroup({ id: "team", name: "Team", memberIds: ["reader"] });
  await store.saveGrant({
    ...grant("group", "docs"),
    subject: { type: "group", id: "team" },
  });
  await store.saveGrant({
    ...grant("user", "docs"),
    subject: { type: "user", id: "gone" },
  });
  await store.saveBookmark("gone", {
    path: "docs",
    starred: true,
    accessedAt: 1,
    visits: 1,
  });
  await store.addTrash({
    id: "trash-2",
    path: "docs",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  client.run("DELETE FROM user WHERE id = 'gone'");
  await store.removeGroup("team");
  await store.restoreTrash("trash-2", "restore");
  expect(await store.grantsForPath("docs")).toEqual([]);
  expect(await store.listBookmarks("gone")).toEqual([]);
});

test("removing trash discards its detached records", async () => {
  await store.saveGrant(grant("purged", "file.txt"));
  await store.addTrash({
    id: "trash-3",
    path: "file.txt",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  await store.removeTrash("trash-3");
  await store.restoreTrash("trash-3", "restore");
  expect(await store.grantsForPath("file.txt")).toEqual([]);
});

test("dead properties follow moves, survive trash and restore, and are copied", async () => {
  const property = (name: string) => ({
    namespace: "urn:test",
    name,
    xml: `<${name} xmlns="urn:test">1</${name}>`,
  });
  await store.patchDavProperties("docs", [property("a")], []);
  await store.patchDavProperties(
    "docs/file.txt",
    [property("b"), property("c")],
    [],
  );
  await store.patchDavProperties(
    "docs/file.txt",
    [{ ...property("b"), xml: '<b xmlns="urn:test">2</b>' }],
    [{ namespace: "urn:test", name: "c" }],
  );
  await store.movePath("docs", "moved");
  const moved = await store.davProperties(["docs", "moved", "moved/file.txt"]);
  expect([...moved.keys()].sort()).toEqual(["moved", "moved/file.txt"]);
  expect(moved.get("moved/file.txt")).toEqual([
    { namespace: "urn:test", name: "b", xml: '<b xmlns="urn:test">2</b>' },
  ]);
  await store.copyDavProperties("moved", "copy");
  expect(
    (await store.davProperties(["copy/file.txt"])).get("copy/file.txt"),
  ).toHaveLength(1);
  await store.addTrash({
    id: "trash-4",
    path: "moved",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  expect((await store.davProperties(["moved", "moved/file.txt"])).size).toBe(0);
  await store.restoreTrash("trash-4", "restore");
  expect((await store.davProperties(["moved", "moved/file.txt"])).size).toBe(2);
});

test("concurrent download claims never exceed the link's limit", async () => {
  await store.createShare({ ...share("limited", "docs"), maxDownloads: 2 });
  const claims = await Promise.all(
    Array.from({ length: 5 }, () => store.claimDownload("limited")),
  );
  expect(claims.filter(Boolean)).toHaveLength(2);
  expect((await store.getShare("token-limited"))?.downloadCount).toBe(2);
});

test("a refunded claim frees one download, and claims racing refunds never exceed the limit", async () => {
  await store.createShare({ ...share("limited", "docs"), maxDownloads: 1 });
  const count = async () =>
    (await store.getShare("token-limited"))?.downloadCount;
  expect(await store.claimDownload("limited")).toBe(true);
  expect(await store.claimDownload("limited")).toBe(false);
  await store.refundDownload("limited");
  expect(await count()).toBe(0);
  // Each round: the holder refunds while others race to claim; at most one claim may stand.
  for (let round = 0; round < 20; round++) {
    expect(await store.claimDownload("limited")).toBe(true);
    const [, ...claims] = await Promise.all([
      store.refundDownload("limited"),
      ...Array.from({ length: 4 }, () => store.claimDownload("limited")),
    ]);
    expect(claims.filter(Boolean).length).toBeLessThanOrEqual(1);
    expect(await count()).toBe(claims.filter(Boolean).length);
    if (claims.some(Boolean)) await store.refundDownload("limited");
  }
  // Never below zero, even refunded without a claim held.
  await store.refundDownload("limited");
  expect(await count()).toBe(0);
});

test("a live link is found by its id whoever made it, and not once turned off", async () => {
  await store.createShare(share("found", "docs"));
  expect(await store.shareById("found")).toMatchObject({
    id: "found",
    targets: ["docs"],
    createdBy: "owner",
  });
  expect(await store.shareById("missing")).toBeNull();
  await store.revokeShare({ kind: "any", id: "found" });
  expect(await store.shareById("found")).toBeNull();
});

test("a link changes only as it was checked: same creator, same members", async () => {
  await store.createShare({ ...share("limited", "docs"), maxDownloads: 2 });
  const settings = {
    expiresAt: 5000,
    maxDownloads: null,
    mode: "view" as const,
    password: { kind: "keep" as const },
  };
  const link = await checked("limited");
  expect(
    await store.updateShare({ ...link, createdBy: "reader" }, settings),
  ).toEqual({ kind: "gone" });
  expect(
    await store.updateShare({ ...link, members: ["moved"] }, settings),
  ).toEqual({ kind: "changed" });
  expect(
    await store.revokeShare({
      kind: "checked",
      link: { ...link, members: ["moved"] },
    }),
  ).toEqual({ kind: "changed" });
  expect((await store.getShare("token-limited"))?.mode).toBe("download");
  expect(await store.updateShare(link, settings)).toMatchObject({
    kind: "done",
    value: { expiresAt: 5000, maxDownloads: null, mode: "view" },
  });
  expect(await store.claimDownload("limited")).toBe(true);
});

test("a link's password is left as stored when kept, and replaced or removed otherwise", async () => {
  await store.createShare({ ...share("locked", "docs"), passwordHash: "one" });
  const link = await checked("locked");
  const settings = {
    expiresAt: null,
    maxDownloads: null,
    mode: "view" as const,
  };
  const hash = async () => (await store.getShare("token-locked"))?.passwordHash;
  await store.updateShare(link, { ...settings, password: { kind: "keep" } });
  expect(await hash()).toBe("one");
  await store.updateShare(link, {
    ...settings,
    password: { kind: "replace", hash: "two" },
  });
  expect(await hash()).toBe("two");
  await store.updateShare(link, {
    ...settings,
    password: { kind: "replace", hash: null },
  });
  expect(await hash()).toBeNull();
});

const fileRequest = (id: string, path: string) => ({
  id,
  token: `request-${id}`,
  path,
  createdBy: "owner",
  createdAt: 1,
  expiresAt: null,
  passwordHash: null,
  note: null,
  maxFileBytes: null,
  maxFiles: 5,
  maxTotalBytes: null,
});

test("file requests follow their folder through moves, and trash suspends them with their upload ledger", async () => {
  await store.fileRequests.create(fileRequest("inbox", "docs/inbox"));
  await store.fileRequests.reserve(
    {
      id: "upload-1",
      requestId: "inbox",
      uploaderHash: "browser",
      size: 10,
      createdAt: 1,
    },
    { activeSince: 0, maxActive: 5, maxPendingBytes: null },
  );
  await store.fileRequests.finishUpload("upload-1", "docs/inbox/a.txt", 2);
  await store.movePath("docs", "moved");
  expect((await store.fileRequests.getByToken("request-inbox"))?.path).toBe(
    "moved/inbox",
  );
  await store.addTrash({
    id: "trash-requests",
    path: "moved",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  expect(await store.fileRequests.getByToken("request-inbox")).toBeNull();
  // A request created at the vacant path while the folder was in trash is not kept on restore.
  await store.fileRequests.create(fileRequest("intruder", "moved/inbox"));
  await store.restoreTrash("trash-requests", "restore");
  expect((await store.fileRequests.getByToken("request-inbox"))?.path).toBe(
    "moved/inbox",
  );
  expect(await store.fileRequests.getByToken("request-intruder")).toBeNull();
  expect(await store.fileRequests.usage("inbox", 0)).toEqual({
    files: 1,
    bytes: 10,
  });
});

test("a folder whose upload links received thousands of files comes back from trash", async () => {
  await store.fileRequests.create({
    ...fileRequest("busy", "busy"),
    maxFiles: null,
  });
  // One statement binding every column of this many rows passes SQLite's 65,535 parameters.
  const received = 9_400;
  client.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${received})
     INSERT INTO nimbus_file_request_upload (id, request_id, uploader_hash, size, created_at, finished_at, name)
     SELECT 'upload-' || i, 'busy', 'browser', 1, 1, 2, 'busy/' || i FROM n`,
  );
  await store.addTrash({
    id: "trash-busy",
    path: "busy",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  await store.restoreTrash("trash-busy", "restore");
  expect((await store.fileRequests.getByToken("request-busy"))?.path).toBe(
    "busy",
  );
  expect(await store.fileRequests.usage("busy", 0)).toEqual({
    files: received,
    bytes: received,
  });
  expect(await store.getTrash("trash-busy")).toBeNull();
});

test("file requests are discarded with content merged into another item, and with trash", async () => {
  await store.fileRequests.create(fileRequest("merged", "merged"));
  await store.claimVacant("merged");
  expect(await store.fileRequests.getByToken("request-merged")).toBeNull();
  await store.fileRequests.create(fileRequest("purged", "purged"));
  await store.addTrash({
    id: "trash-purged",
    path: "purged",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  await store.removeTrash("trash-purged");
  await store.restoreTrash("trash-purged", "restore");
  expect(await store.fileRequests.getByToken("request-purged")).toBeNull();
});

test("trash rows saved without file requests still restore", async () => {
  await store.saveGrant(grant("legacy", "legacy"));
  await store.addTrash({
    id: "trash-legacy",
    path: "legacy",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  client.run(
    `UPDATE nimbus_trash SET detached_access = json_remove(detached_access, '$.fileRequests') WHERE id = 'trash-legacy'`,
  );
  await store.restoreTrash("trash-legacy", "restore");
  expect((await store.grantsForPath("legacy")).map((row) => row.id)).toEqual([
    "legacy",
  ]);
});

const version = (id: string, path: string) => ({
  id,
  path,
  name: path.split("/").at(-1) ?? path,
  size: 1,
  modifiedAt: 1,
  archivedAt: 1,
  archivedBy: null,
});
const historyPaths = async () =>
  (await store.versions.archivedBefore(Number.MAX_SAFE_INTEGER))
    .map((row) => row.path)
    .sort();

test("file history moves with its file on rename, trash and restore, in the same transactions as links", async () => {
  const ids = [
    "a1b2c3d4-0000-4000-8000-000000000001",
    "a1b2c3d4-0000-4000-8000-000000000002",
    "a1b2c3d4-0000-4000-8000-000000000003",
    "a1b2c3d4-0000-4000-8000-000000000004",
  ];
  await store.versions.add(version(ids[0] ?? "", "a_%/report 😀.txt"));
  await store.versions.add(version(ids[1] ?? "", "a_%"));
  await store.versions.add(version(ids[2] ?? "", "a_%b/other.txt"));
  // Left at the destination by a file removed outside Nimbus.
  await store.versions.add(version(ids[3] ?? "", "moved/report 😀.txt"));
  await store.movePath("a_%", "moved");
  expect(await historyPaths()).toEqual([
    "a_%b/other.txt",
    "moved",
    "moved/report 😀.txt",
  ]);
  expect(
    (await store.versions.list("moved/report 😀.txt")).map((row) => row.id),
  ).toEqual([ids[0]]);
  await store.addTrash({
    id: "trash-v",
    path: "moved",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  expect(await historyPaths()).toEqual([
    ".nimbus/trash/trash-v",
    ".nimbus/trash/trash-v/report 😀.txt",
    "a_%b/other.txt",
  ]);
  // History recorded at the vacant path while the item was in trash does not survive restoration.
  await store.versions.add(
    version("b1b2c3d4-0000-4000-8000-000000000005", "moved/report 😀.txt"),
  );
  await store.restoreTrash("trash-v", "restore");
  expect(await historyPaths()).toEqual([
    "a_%b/other.txt",
    "moved",
    "moved/report 😀.txt",
  ]);
  expect(
    (await store.versions.removeAt("moved")).map((row) => row.path).sort(),
  ).toEqual(["moved", "moved/report 😀.txt"]);
  expect(await historyPaths()).toEqual(["a_%b/other.txt"]);
});

test("path prefix matches use the path indexes", async () => {
  for (const [table, index] of [
    ["nimbus_file_version", "nimbus_file_version_path"],
    ["nimbus_grant", "nimbus_grant_path"],
    ["nimbus_share_target", "nimbus_share_target_path"],
    ["nimbus_bookmark", "nimbus_bookmark_path"],
    ["nimbus_file_request", "nimbus_file_request_path"],
  ] as const) {
    const plan = client
      .query<{ detail: string }, [string, string, string]>(
        `EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE path = ? OR (path >= ? AND path < ?)`,
      )
      .all("docs", "docs/", "docs0");
    expect(plan.map((row) => row.detail).join("\n")).toContain(index);
  }
});

test("concurrent writes and transactions all commit", async () => {
  // With an asynchronous driver, overlapping transactions failed with SQLITE_BUSY.
  const results = await Promise.allSettled([
    store.saveGroup({ id: "one", name: "One", memberIds: ["reader"] }),
    store.saveGroup({ id: "two", name: "Two", memberIds: ["reader"] }),
    store.saveGrant(grant("during", "docs")),
    store.movePath("docs", "papers"),
    store.saveBookmark("reader", {
      path: "x",
      starred: true,
      accessedAt: 1,
      visits: 1,
    }),
  ]);
  expect(results.map((result) => result.status)).toEqual(
    Array.from({ length: 5 }, () => "fulfilled"),
  );
  expect((await store.listGroups()).map((group) => group.id).sort()).toEqual([
    "one",
    "two",
  ]);
});

test("concurrent moves, trashes, restores and their pending changes commit together, not once per item", async () => {
  const items = Array.from({ length: 20 }, (_, index) => `item-${index}`);
  for (const item of items) await store.saveGrant(grant(`g-${item}`, item));
  const transactions = spyOn(database, "transaction");
  // One transaction per group, which commits early once it has run for 20 ms on a slow machine.
  const commits = async (work: Promise<unknown>[]) => {
    transactions.mockClear();
    await Promise.all(work);
    return transactions.mock.calls.length;
  };
  expect(
    await commits(
      items.map((item) =>
        store.addPendingChange({
          id: `pending-${item}`,
          identity: "1:1:born:1",
          kind: "move",
          from: item,
          to: `moved/${item}`,
        }),
      ),
    ),
  ).toBeLessThan(items.length / 4);
  expect(
    await commits(
      items.map((item) =>
        store.movePath(item, `moved/${item}`, `pending-${item}`),
      ),
    ),
  ).toBeLessThan(items.length / 4);
  expect(await store.listPendingChanges()).toEqual([]);
  expect(
    await commits(
      items.map((item, index) =>
        store.addTrash({
          id: `trash-${index}`,
          path: `moved/${item}`,
          deletedBy: "owner",
          deletedAt: 1,
          expiresAt: 2,
        }),
      ),
    ),
  ).toBeLessThan(items.length / 4);
  expect((await paths()).grants).toEqual([]);
  expect(
    await commits(
      items.map((_, index) => store.restoreTrash(`trash-${index}`, "restore")),
    ),
  ).toBeLessThan(items.length / 4);
  expect((await paths()).grants).toEqual(
    items.map((item) => `moved/${item}`).sort(),
  );
  expect(
    await commits(
      items.slice(0, 10).map((item, index) =>
        store.addTrash({
          id: `trash-${index}`,
          path: `moved/${item}`,
          deletedBy: "owner",
          deletedAt: 1,
          expiresAt: 2,
        }),
      ),
    ),
  ).toBeLessThan(items.length / 4);
  expect(
    await commits(
      items.slice(0, 10).map((_, index) => store.removeTrash(`trash-${index}`)),
    ),
  ).toBeLessThan(items.length / 4);
  expect(await store.listTrash(null)).toEqual([]);
});

test("concurrent removals of file history commit together and return what each removed", async () => {
  const locations = Array.from({ length: 10 }, (_, index) => `gone-${index}`);
  for (const [index, location] of locations.entries())
    await store.versions.add(
      version(
        `c1b2c3d4-0000-4000-8000-00000000000${index}`,
        `${location}/a.txt`,
      ),
    );
  const transactions = spyOn(database, "transaction");
  const removed = await Promise.all(
    locations.map((location) => store.versions.removeAt(location)),
  );
  // In shared transactions, not a commit of their own each.
  expect(transactions.mock.calls.length).toBeGreaterThan(0);
  expect(transactions.mock.calls.length).toBeLessThan(locations.length / 4);
  expect(removed.map((rows) => rows.map((row) => row.path))).toEqual(
    locations.map((location) => [`${location}/a.txt`]),
  );
  expect(await historyPaths()).toEqual([]);
});

test("the access epoch changes with every grant, group, membership and account change, whoever writes it", async () => {
  const changes: [string, () => Promise<unknown> | unknown][] = [
    ["grant saved", () => store.saveGrant(grant("e1", "docs"))],
    ["grant moved", () => store.movePath("docs", "papers")],
    ["grant removed", () => store.removeGrant("e1")],
    [
      "group saved",
      () => store.saveGroup({ id: "t", name: "T", memberIds: ["reader"] }),
    ],
    [
      "membership removed by sign-in sync",
      () =>
        client.run("DELETE FROM nimbus_group_member WHERE user_id = 'reader'"),
    ],
    ["group removed", () => store.removeGroup("t")],
    [
      "account disabled by Better Auth",
      () => client.run("UPDATE user SET banned = 1 WHERE id = 'reader'"),
    ],
    [
      "account removed",
      () => client.run("DELETE FROM user WHERE id = 'reader'"),
    ],
  ];
  for (const [name, change] of changes) {
    const before = await store.accessEpoch();
    await change();
    expect({ name, changed: (await store.accessEpoch()) !== before }).toEqual({
      name,
      changed: true,
    });
  }
  const steady = await store.accessEpoch();
  await store.createShare(share("unrelated", "docs"));
  await store.saveBookmark("owner", {
    path: "docs",
    starred: true,
    accessedAt: 1,
    visits: 1,
  });
  expect(await store.accessEpoch()).toBe(steady);
});

test("cached access follows revoked grants and disabled accounts on the next request", async () => {
  const { getAccess } = await import("@nimbus/api/access");
  await store.saveGrant(grant("read-docs", "docs"));
  expect((await getAccess(store, "reader")).can("docs/a.txt", "read")).toBe(
    true,
  );
  // Unchanged epoch: the same access object is reused.
  expect(await getAccess(store, "reader")).toBe(
    await getAccess(store, "reader"),
  );
  await store.removeGrant("read-docs");
  expect((await getAccess(store, "reader")).can("docs/a.txt", "read")).toBe(
    false,
  );
  await store.saveGrant(grant("read-docs", "docs"));
  await getAccess(store, "reader");
  client.run("UPDATE user SET banned = 1 WHERE id = 'reader'");
  await expect(getAccess(store, "reader")).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
});

test("shared paths list each live path with sharing once, by kind, without trashed records", async () => {
  expect(await store.sharedPaths()).toEqual({
    grants: [],
    links: [],
    fileRequests: [],
    bookmarks: [],
    libraryFolders: [],
  });
  await store.saveGrant(grant("root", ""));
  await store.saveGrant(grant("team", "team"));
  await store.createShare(share("link", "team/users"));
  await store.fileRequests.create(fileRequest("drop", "team/users"));
  for (const userId of ["owner", "reader"])
    await store.saveBookmark(userId, {
      path: "team/users/a",
      starred: false,
      accessedAt: 1,
      visits: 1,
    });
  await store.createShare(share("trashed", "old"));
  await store.addTrash({
    id: "trash-old",
    path: "old",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  const shared = await store.sharedPaths();
  expect({ ...shared, grants: [...shared.grants].sort() }).toEqual({
    grants: ["", "team"],
    links: ["team/users"],
    fileRequests: ["team/users"],
    bookmarks: ["team/users/a"],
    libraryFolders: [],
  });
});

test("home containers are recorded once and can be forgotten", async () => {
  expect(await store.listHomeContainers()).toEqual([]);
  await store.addHomeContainer("users");
  await expect(store.addHomeContainer("users")).rejects.toThrow();
  await store.addHomeContainer("team/people");
  expect((await store.listHomeContainers()).sort()).toEqual([
    "team/people",
    "users",
  ]);
  await store.removeHomeContainer("users");
  expect(await store.listHomeContainers()).toEqual(["team/people"]);
});

test("records opens and stars of a bookmark in one statement each", async () => {
  await store.recordBookmark("reader", "docs/a.txt", { type: "open" }, 10);
  await Promise.all(
    Array.from({ length: 10 }, (_, at) =>
      store.recordBookmark("reader", "docs/a.txt", { type: "open" }, 20 + at),
    ),
  );
  await store.recordBookmark(
    "reader",
    "docs/a.txt",
    { type: "star", starred: true },
    99,
  );
  // Starring a path never opened makes a bookmark with no visits.
  await store.recordBookmark(
    "reader",
    "docs/b.txt",
    { type: "star", starred: true },
    50,
  );
  expect(
    (await store.listBookmarks("reader"))
      .map(({ path, starred, accessedAt, visits }) => ({
        path,
        starred,
        accessedAt,
        visits,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    { path: "docs/a.txt", starred: true, accessedAt: 29, visits: 11 },
    { path: "docs/b.txt", starred: true, accessedAt: 50, visits: 0 },
  ]);
});

const day = 24 * 60 * 60 * 1000;
const revokedRows = () =>
  client
    .query<{ owner: string }, []>("SELECT owner FROM nimbus_revoked_share")
    .all();

test("a revoked link reads as turned off for 90 days, then as unknown, and is pruned", async () => {
  setSystemTime(new Date(1_000 * day));
  await store.createShare(share("old", "a"));
  await store.revokeShare({ kind: "any", id: "old" });
  expect(await store.wasShareRevoked("token-old")).toBe(true);
  expect(await store.wasShareRevoked("token-never")).toBe(false);

  setSystemTime(new Date(1_090 * day + 1));
  // Past 90 days it reads as unknown even before anything prunes it.
  expect(await store.wasShareRevoked("token-old")).toBe(false);
  expect(revokedRows()).toHaveLength(1);
  // The next revoke prunes it, and so does the retention job.
  await store.createShare(share("next", "b"));
  await store.revokeShare({ kind: "any", id: "next" });
  expect(revokedRows()).toHaveLength(1);
  setSystemTime(new Date(1_181 * day));
  await store.pruneRevokedShares(Date.now());
  expect(revokedRows()).toHaveLength(0);
  setSystemTime();
});

test("an owner keeps at most the 1,000 most recent revoked links", async () => {
  for (let index = 0; index < 1_003; index++) {
    setSystemTime(new Date(1_000 * day + index));
    await store.createShare(share(`s${index}`, `p${index}`));
    await store.revokeShare({ kind: "any", id: `s${index}` });
  }
  setSystemTime(new Date(1_000 * day + 1_003));
  await store.createShare({ ...share("theirs", "q"), createdBy: "reader" });
  await store.revokeShare({ kind: "any", id: "theirs" });
  expect(revokedRows().filter((row) => row.owner === "owner")).toHaveLength(
    1_000,
  );
  expect(revokedRows().filter((row) => row.owner === "reader")).toHaveLength(1);
  expect(await store.wasShareRevoked("token-s0")).toBe(false);
  expect(await store.wasShareRevoked("token-s2")).toBe(false);
  expect(await store.wasShareRevoked("token-s3")).toBe(true);
  expect(await store.wasShareRevoked("token-s1002")).toBe(true);
  setSystemTime();
});

test("a link to several items follows each through moves, and loses each trashed one for good", async () => {
  await store.createShare(share("items", "b.txt", "a", "c"));
  const targets = async () => [
    ...((await store.getShare("token-items"))?.targets ?? []),
  ];
  expect(await targets()).toEqual(["a", "b.txt", "c"]);
  expect(
    (await store.sharingAt(["b.txt"])).links.map((link) => [...link.targets]),
  ).toEqual([["a", "b.txt", "c"]]);
  expect((await store.sharedPaths()).links.sort()).toEqual(["a", "b.txt", "c"]);

  await store.movePath("a", "moved/a");
  expect(await targets()).toEqual(["b.txt", "c", "moved/a"]);

  const trash = async (id: string, path: string) =>
    (
      await store.addTrash({
        id,
        path,
        deletedBy: "owner",
        deletedAt: 1,
        expiresAt: 2,
      })
    ).map(({ kind, removed }) => ({ kind, removed }));
  expect(await trash("trash-b", "b.txt")).toEqual([
    { kind: "detached", removed: ["b.txt"] },
  ]);
  expect(await targets()).toEqual(["c", "moved/a"]);
  expect((await store.sharingAt(["b.txt"])).links).toEqual([]);
  expect(await trash("trash-moved", "moved")).toEqual([
    { kind: "detached", removed: ["moved/a"] },
  ]);
  await store.restoreTrash("trash-b", "restore");
  expect(await targets()).toEqual(["c"]);
  expect(await trash("trash-c", "c")).toEqual([
    { kind: "deleted", removed: ["c"] },
  ]);
  expect(await store.getShare("token-items")).toBeNull();
  expect(await store.wasShareRevoked("token-items")).toBe(true);
  expect((await store.sharedPaths()).links).toEqual([]);
  // Restored in any order, no item returns to the link, and the link does not come back.
  await store.restoreTrash("trash-c", "restore");
  await store.restoreTrash("trash-moved", "restore");
  expect(await store.getShare("token-items")).toBeNull();
  expect(
    client
      .query<{ n: number }, []>("SELECT count(*) AS n FROM nimbus_share_target")
      .get()?.n,
  ).toBe(0);
  // An item in no link is trashed without a change to any.
  expect(await trash("trash-unshared", "b.txt")).toEqual([]);
});

test("undoing a trash that never moved its item returns it to its links, and brings back the link it emptied", async () => {
  await store.createShare(share("both", "a", "b"));
  await store.createShare({ ...share("only", "a"), maxDownloads: 3 });
  const item = (id: string) => ({
    id,
    path: "a",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  await store.addTrash(item("failed"));
  expect(await store.getShare("token-only")).toBeNull();
  await store.restoreTrash("failed", "undo");
  expect([...((await store.getShare("token-both"))?.targets ?? [])]).toEqual([
    "a",
    "b",
  ]);
  expect(await store.getShare("token-only")).toMatchObject({
    targets: ["a"],
    maxDownloads: 3,
  });
  expect(await store.wasShareRevoked("token-only")).toBe(false);
  // Restored from trash instead, it comes back to no link.
  await store.addTrash(item("done"));
  await store.restoreTrash("done", "restore");
  expect([...((await store.getShare("token-both"))?.targets ?? [])]).toEqual([
    "b",
  ]);
  expect(await store.getShare("token-only")).toBeNull();
});

test("a link loses only the items claimed at a vacant path, and is removed with its last", async () => {
  await store.createShare(share("items", "a", "b"));
  await store.claimVacant("a");
  expect([...((await store.getShare("token-items"))?.targets ?? [])]).toEqual([
    "b",
  ]);
  await store.claimVacant("b");
  expect(await store.getShare("token-items")).toBeNull();
  expect(
    client
      .query<{ n: number }, []>("SELECT count(*) AS n FROM nimbus_share_target")
      .get()?.n,
  ).toBe(0);
});

test("a link moved inside another of its items is opened through the outer one", async () => {
  await store.createShare(share("items", "a", "b"));
  await store.movePath("b", "a/b");
  expect([...((await store.getShare("token-items"))?.targets ?? [])]).toEqual([
    "a",
  ]);
});

test("a link changes only while every member it stored and the access epoch are as read in one snapshot", async () => {
  await store.createShare(share("items", "a", "b"));
  await store.movePath("b", "a/b");
  const read = await store.shareSnapshot("items");
  // The nested member is stored, though the link opens it through "a".
  expect(read).toMatchObject({
    share: { targets: ["a"] },
    members: ["a", "a/b"],
  });
  const settings = {
    expiresAt: null,
    maxDownloads: 5,
    mode: "view" as const,
    password: { kind: "keep" as const },
  };
  const stale = await checked("items");
  await store.saveGrant(grant("meanwhile", "elsewhere"));
  expect(await store.updateShare(stale, settings)).toEqual({ kind: "changed" });
  expect(await store.removeShareMembers(stale, ["a/b"])).toEqual({
    kind: "changed",
  });
  expect(await store.revokeShare({ kind: "checked", link: stale })).toEqual({
    kind: "changed",
  });
  const moved = await checked("items");
  await store.movePath("a/b", "c");
  expect(await store.updateShare(moved, settings)).toEqual({ kind: "changed" });
  await store.movePath("c", "a/b");
  // Exactly the stored members named go, nested ones too.
  expect(
    await store.removeShareMembers(await checked("items"), ["a/b"]),
  ).toEqual({ kind: "done", value: "detached" });
  expect((await store.shareSnapshot("items"))?.members).toEqual(["a"]);
  expect(
    await store.updateShare(await checked("items"), settings),
  ).toMatchObject({ kind: "done", value: { maxDownloads: 5, targets: ["a"] } });
  expect(await store.removeShareMembers(await checked("items"), ["a"])).toEqual(
    { kind: "done", value: "deleted" },
  );
  expect(await store.getShare("token-items")).toBeNull();
  expect(
    client
      .query<{ n: number }, []>("SELECT count(*) AS n FROM nimbus_share")
      .get()?.n,
  ).toBe(0);
  expect(await store.removeShareMembers(moved, ["a"])).toEqual({
    kind: "gone",
  });
});

test("a link's creator turns it off whatever it holds now", async () => {
  await store.createShare(share("items", "a", "b"));
  const stale = await checked("items");
  await store.movePath("b", "c");
  expect(await store.revokeShare({ kind: "checked", link: stale })).toEqual({
    kind: "changed",
  });
  expect(await store.revokeShare({ kind: "any", id: "items" })).toEqual({
    kind: "done",
    value: undefined,
  });
  expect(await store.getShare("token-items")).toBeNull();
  expect(await store.wasShareRevoked("token-items")).toBe(true);
  expect(await store.revokeShare({ kind: "any", id: "items" })).toEqual({
    kind: "gone",
  });
});

test("trash rows saved with a link by earlier releases restore the item and discard the link", async () => {
  await store.createShare(share("legacy", "legacy"));
  await store.addTrash({
    id: "trash-legacy",
    path: "legacy",
    deletedBy: "owner",
    deletedAt: 1,
    expiresAt: 2,
  });
  // Earlier releases kept a trashed item's link whole on its trash record.
  const { targets: _targets, ...legacy } = share("legacy", "legacy");
  client.run("DELETE FROM nimbus_share WHERE id = 'legacy'");
  client.run(
    `UPDATE nimbus_trash SET detached_access = json_remove(json_set(detached_access, '$.shares', json(?)), '$.shareTargets') WHERE id = 'trash-legacy'`,
    [JSON.stringify([{ ...legacy, path: "legacy" }])],
  );
  await store.restoreTrash("trash-legacy", "restore");
  expect(await store.listTrash(null)).toEqual([]);
  expect(await store.getShare("token-legacy")).toBeNull();
  expect(
    client
      .query<{ n: number }, []>("SELECT count(*) AS n FROM nimbus_share")
      .get()?.n,
  ).toBe(0);
});

test("a link is created only while access is as it was checked", async () => {
  const checked = await store.accessEpoch();
  await store.saveGrant(grant("revoked", "shared"));
  expect(await store.createShare(share("stale", "shared"), checked)).toBe(
    false,
  );
  expect(await store.getShare("token-stale")).toBeNull();
  expect(
    await store.createShare(
      share("current", "shared"),
      await store.accessEpoch(),
    ),
  ).toBe(true);
  expect(await store.getShare("token-current")).not.toBeNull();
});
