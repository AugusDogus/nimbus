import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { accessFor } from "@nimbus/api/access";
import { io, runDrive } from "@nimbus/api/drive-runtime";
import type { Share } from "@nimbus/api/drive-store";
import type { FileRequest } from "@nimbus/api/file-request";
import { linkTargets } from "@nimbus/api/testing";
import {
  fileRequestCookies,
  isFileRequestUnlocked,
} from "./file-request-access";
import { Links } from "./implementation/links";
import { archiveAccess } from "./implementation/public-links";
import { RequestUploads, reserved } from "./implementation/upload-sessions";
import { isShareUnlocked, shareCookies } from "./public-share";
import type { UnlockStage } from "./unlock-cookie";

const unlockedAt = 1_800_000_000_000;
const pastTheHour = unlockedAt + 60 * 60 * 1000 + 1;
const uploadId = "0123456789abcdef0123456789abcdef";

let root: string;
let previousRoot: string | undefined;
beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret";
  previousRoot = process.env.NIMBUS_DATA_ROOT;
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-unlock-expiry-"));
  process.env.NIMBUS_DATA_ROOT = root;
  await mkdir(path.join(root, "docs"));
  setSystemTime(unlockedAt);
});
afterEach(async () => {
  setSystemTime();
  await rm(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
  else process.env.NIMBUS_DATA_ROOT = previousRoot;
});

const share = {
  id: "share",
  token: "token",
  targets: linkTargets("docs"),
  createdBy: "owner",
  createdAt: 0,
  expiresAt: null,
  passwordHash: "hash",
  downloadCount: 0,
  maxDownloads: null,
  mode: "download",
} satisfies Share;
const link = {
  id: "link",
  token: "token",
  path: "docs",
  createdBy: "owner",
  createdAt: 0,
  expiresAt: null,
  passwordHash: "hash",
  note: null,
  maxFileBytes: null,
  maxFiles: null,
  maxTotalBytes: null,
} satisfies FileRequest;
const owner = accessFor(
  {
    id: "owner",
    name: "Owner",
    email: "owner@example.test",
    role: "admin",
    banned: false,
  },
  [],
);

/** The links as stored now, which an owner may have changed since the visitor's request arrived. */
const links = (stored: { share?: Share; request?: FileRequest }) =>
  Layer.succeed(Links, {
    share: () => Effect.succeed(stored.share ?? null),
    revoked: () => Effect.succeed(false),
    request: () => Effect.succeed(stored.request ?? null),
    access: () => Effect.succeed(owner),
  });
const visitor = (cookies: readonly string[]) =>
  new Request("http://localhost/", {
    headers: { cookie: cookies[0]?.split(";")[0] ?? "" },
  });

test("a folder download outlasts the unlock it started with, but not a new password", async () => {
  const request = visitor(shareCookies(share));
  const recheck = (stored: Share) =>
    runDrive(
      archiveAccess(request, "token", "").pipe(
        Effect.provide(links({ share: stored })),
      ),
    );
  setSystemTime(pastTheHour);
  // A new request needs the password again.
  expect(isShareUnlocked(share, request)).toBe(false);
  expect((await recheck(share)).can("docs", "read")).toBe(true);
  await expect(recheck({ ...share, passwordHash: "changed" })).rejects.toThrow(
    "password again",
  );
});

test("an upload is published after its unlock ran out while it was sent, but not after a new password", async () => {
  const request = visitor(fileRequestCookies(link));
  const uploads = Layer.succeed(RequestUploads, {
    read: () =>
      Effect.succeed({
        id: uploadId,
        requestId: "link",
        uploaderHash: "browser",
        size: 1,
        createdAt: 0,
      }),
    hash: () => Effect.succeed("browser"),
    unlocked: (stored, incoming, stage) =>
      io("check password", async () =>
        isFileRequestUnlocked(stored, incoming, stage),
      ),
    limit: () => Effect.void,
    maxActive: 20,
  });
  const check = (stored: FileRequest, stage: UnlockStage) =>
    reserved(request, uploadId, stage).pipe(
      Effect.provide(Layer.merge(uploads, links({ request: stored }))),
      Effect.match({
        onFailure: (error) => ("body" in error ? error.body : error),
        onSuccess: ({ id }) => id,
      }),
      runDrive,
    );
  const refused = "Enter this link's password before uploading.";
  expect(await check(link, "arriving")).toBe("link");
  setSystemTime(pastTheHour);
  expect(await check(link, "arriving")).toBe(refused);
  expect(await check(link, "admitted")).toBe("link");
  expect(await check({ ...link, passwordHash: "changed" }, "admitted")).toBe(
    refused,
  );
});
