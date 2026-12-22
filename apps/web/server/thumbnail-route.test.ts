import * as Effect from "effect/Effect";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Share } from "@nimbus/api/drive-store";
import { linkTargets } from "@nimbus/api/testing";
import { FileKind } from "@/lib/file-kind";
import { thumbnailTag } from "./thumbnails";
import { ThumbnailRoute } from "./thumbnail-route";

let root: string;
const previousRoot = process.env.NIMBUS_DATA_ROOT;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-thumbnail-route-"));
  process.env.NIMBUS_DATA_ROOT = root;
  await writeFile(path.join(root, "photo.png"), "not drawn here");
});
afterEach(async () => {
  if (previousRoot === undefined) delete process.env.NIMBUS_DATA_ROOT;
  else process.env.NIMBUS_DATA_ROOT = previousRoot;
  await rm(root, { recursive: true, force: true });
});

const share: Share = {
  id: "link",
  token: "token",
  targets: linkTargets("photo.png"),
  createdBy: "user-1",
  createdAt: 0,
  expiresAt: null,
  passwordHash: null,
  downloadCount: 0,
  maxDownloads: null,
  mode: "download",
};

test("a cached thumbnail is confirmed only while its link still holds the item", async () => {
  const stats = await stat(path.join(root, "photo.png"));
  const etag = `"${thumbnailTag({
    relative: "photo.png",
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    kind: FileKind.of("photo.png"),
  })}"`;
  const ask = (held: boolean) =>
    ThumbnailRoute.serve(
      new Request("http://localhost/api/share/token/thumbnail?path=", {
        headers: { "if-none-match": etag },
      }),
      () =>
        Effect.succeed({
          access: { require: () => undefined },
          relative: "photo.png",
          share,
          held: Effect.succeed(held),
        }),
    );
  expect((await ask(true)).status).toBe(304);
  const refused = await ask(false);
  expect(refused.status).toBe(404);
  expect(refused.headers.get("etag")).toBeNull();
});
