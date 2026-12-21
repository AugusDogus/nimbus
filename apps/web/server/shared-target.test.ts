import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { accessFor, getAccess } from "@nimbus/api/access";
import type { Share } from "@nimbus/api/drive-store";
import { createTestDriveStore, linkTargets } from "@nimbus/api/testing";
import { SharedPaths } from "./shared-paths";
import { archiveAccess, sharedTarget } from "./shared-target";

let root: string;
let previousRoot: string | undefined;
beforeEach(async () => {
  previousRoot = process.env.NIMBUS_DATA_ROOT;
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-public-share-"));
  process.env.NIMBUS_DATA_ROOT = root;
  await mkdir(path.join(root, "docs"));
  await mkdir(path.join(root, "a/b"), { recursive: true });
  await mkdir(path.join(root, "a/bc"));
  await writeFile(path.join(root, "a/b/x.txt"), "x");
  await writeFile(path.join(root, "a/bc/y.txt"), "y");
  await writeFile(path.join(root, "a/notes.txt"), "notes");
  await writeFile(path.join(root, "secret.txt"), "secret");
  await mkdir(path.join(root, "one"));
  await mkdir(path.join(root, "two"));
  await writeFile(path.join(root, "one/report.pdf"), "first");
  await writeFile(path.join(root, "two/report.pdf"), "second");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
  else process.env.NIMBUS_DATA_ROOT = previousRoot;
});

const share: Share = {
  id: "share",
  token: "token",
  targets: linkTargets("docs"),
  createdBy: "user-1",
  createdAt: 0,
  expiresAt: null,
  passwordHash: null,
  downloadCount: 0,
  maxDownloads: null,
  mode: "download",
};
const items: Share = { ...share, targets: linkTargets("a/b", "a/notes.txt") };
const owner = () => getAccess(createTestDriveStore().store, "user-1");

test("a link's access reads inside its path and carries none of its creator's other rights", async () => {
  const creator = await owner();
  expect(creator.isAdmin).toBe(true);
  const { access } = await sharedTarget(share, share.targets, creator, "");
  expect(access.isAdmin).toBe(false);
  expect(access.grants).toEqual([]);
  expect(() => access.requireAdmin()).toThrow();
  expect(access.can("docs/a.txt", "read")).toBe(true);
  expect(access.can("docs/a.txt", "write")).toBe(false);
  expect(access.can("other.txt", "read")).toBe(false);
});

test("a folder download stops once its link needs its password again or allows previews only", async () => {
  const creator = await owner();
  const access = await archiveAccess(share, share.targets, creator, true, "");
  expect(access.can("docs/a.txt", "read")).toBe(true);
  await expect(
    archiveAccess(share, share.targets, creator, false, ""),
  ).rejects.toThrow("password again");
  await expect(
    archiveAccess({ ...share, mode: "view" }, share.targets, creator, true, ""),
  ).rejects.toThrow("previews only");
});

test("a link to several items lists them at its top and names each by its own name", async () => {
  const creator = await owner();
  const top = await sharedTarget(items, items.targets, creator, "");
  expect(top.place).toEqual({ kind: "items" });
  const inside = await sharedTarget(items, items.targets, creator, "b/x.txt");
  expect(inside.place).toMatchObject({
    kind: "entry",
    within: "a/b",
    target: { relative: "a/b/x.txt" },
  });
  const file = await sharedTarget(items, items.targets, creator, "notes.txt");
  expect(file.place).toMatchObject({ target: { relative: "a/notes.txt" } });
});

test("a link to several items reads only within one of them", async () => {
  const { access } = await sharedTarget(
    items,
    items.targets,
    await owner(),
    "",
  );
  expect(access.can("a/b", "read")).toBe(true);
  expect(access.can("a/b/x.txt", "read")).toBe(true);
  expect(access.can("a/notes.txt", "read")).toBe(true);
  expect(access.canBrowse("a/b")).toBe(true);
  // Outside every target: the parent, a sibling sharing a prefix, and elsewhere.
  for (const outside of [
    "",
    "a",
    "a/bc",
    "a/bc/y.txt",
    "a/notes.txt.bak",
    "a/notes",
    "secret.txt",
  ]) {
    expect(access.can(outside, "read")).toBe(false);
    expect(access.canBrowse(outside)).toBe(false);
  }
  expect(access.can("a/b/x.txt", "write")).toBe(false);
  expect(() => access.require("a/bc/y.txt", "read")).toThrow(
    "does not grant access",
  );
});

test("a visitor's path cannot leave the link's items by name, traversal or encoding", async () => {
  const creator = await owner();
  const open = (child: string) =>
    sharedTarget(items, items.targets, creator, child);
  for (const child of [
    "bc",
    "bc/y.txt",
    "a",
    "..",
    "../secret.txt",
    "b/../bc/y.txt",
    "b/../../secret.txt",
    "notes.txt/../b/x.txt",
    "/secret.txt",
    "./b",
  ])
    await expect(open(child)).rejects.toThrow("outside the shared folder");
  // Encoded dots are a name, not a step up: they stay inside the item they start in.
  for (const child of ["b/%2e%2e/bc", "b/..%2fbc", "b/%252e%252e"]) {
    const { place } = await open(child);
    expect(place).toMatchObject({ kind: "entry", within: "a/b" });
    if (place.kind === "entry")
      expect(place.target.relative.startsWith("a/b/")).toBe(true);
  }
});

test("a link to one item keeps paths relative to it, so a sibling with a shared prefix stays out", async () => {
  const creator = await owner();
  const one: Share = { ...share, targets: linkTargets("a/b") };
  const { place } = await sharedTarget(one, one.targets, creator, "x.txt");
  expect(place).toMatchObject({ target: { relative: "a/b/x.txt" } });
  await expect(
    sharedTarget(one, one.targets, creator, "../bc/y.txt"),
  ).rejects.toThrow("outside the shared folder");
});

test("an item its creator can no longer read does not open through the link", async () => {
  // The creator manages a/b but has lost access to a/notes.txt.
  const creator = accessFor(
    {
      id: "user-1",
      name: "Owner",
      role: "user",
      banned: false,
      email: "owner@example.test",
    },
    [
      {
        id: "grant",
        path: "a/b",
        subject: { type: "user", id: "user-1" },
        permission: "admin",
      },
    ],
  );
  const { access } = await sharedTarget(items, items.targets, creator, "");
  expect(access.can("a/b/x.txt", "read")).toBe(true);
  expect(access.can("a/notes.txt", "read")).toBe(false);
});

test("items of one link that share a name each open under a name of their own", async () => {
  const twins: Share = {
    ...share,
    targets: linkTargets("one/report.pdf", "two/report.pdf", "a/notes.txt"),
  };
  expect([...SharedPaths.names(twins.targets)]).toEqual([
    ["a/notes.txt", "notes.txt"],
    ["one/report.pdf", "report.pdf"],
    ["two/report.pdf", "report (2).pdf"],
  ]);
  expect(SharedPaths.visible(twins, "two/report.pdf", "two/report.pdf")).toBe(
    "report (2).pdf",
  );
  const creator = await owner();
  const open = (child: string) =>
    sharedTarget(twins, twins.targets, creator, child);
  expect((await open("report.pdf")).place).toMatchObject({
    target: { relative: "one/report.pdf" },
  });
  expect((await open("report (2).pdf")).place).toMatchObject({
    target: { relative: "two/report.pdf" },
  });
  // Names follow every item of the link, so one its creator cannot open keeps the others' names.
  expect(
    (
      await sharedTarget(
        twins,
        linkTargets("two/report.pdf"),
        creator,
        "report (2).pdf",
      )
    ).place,
  ).toMatchObject({ target: { relative: "two/report.pdf" } });
  await expect(
    sharedTarget(twins, linkTargets("two/report.pdf"), creator, "report.pdf"),
  ).rejects.toThrow("outside the shared folder");
});

test("a path outside a link's item is refused before the disk is read, so it reveals no link on the way", async () => {
  await symlink(path.join(root, "secret.txt"), path.join(root, "a/shortcut"));
  await symlink(path.join(root, "a"), path.join(root, "a/b/inner"));
  const creator = await owner();
  const open = (child: string) =>
    sharedTarget(items, items.targets, creator, child);
  for (const child of [
    "b/../shortcut",
    "b/../shortcut/x",
    "notes.txt/../shortcut",
  ])
    await expect(open(child)).rejects.toThrow("outside the shared folder");
  // Inside the item, a symbolic link is still refused.
  await expect(open("b/inner/notes.txt")).rejects.toThrow(/symbolic link/i);
});
