import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAccess } from "@nimbus/api/access";
import { createTestDriveStore, linkTargets } from "@nimbus/api/testing";
import { BufferSource, Input, MP4 } from "mediabunny";
import { videoEncoder } from "./video-encoder";
import { VideoRoute } from "./video-route";

describe.skipIf(!videoEncoder())(
  "compatible video on a one-view public link",
  () => {
    let root: string;
    const previous = process.env.NIMBUS_DATA_ROOT;
    const relative = "movie.mp4";
    beforeEach(async () => {
      process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret";
      root = await mkdtemp(path.join(os.tmpdir(), "nimbus-video-"));
      process.env.NIMBUS_DATA_ROOT = root;
    });
    afterEach(async () => {
      if (previous === undefined) delete process.env.NIMBUS_DATA_ROOT;
      else process.env.NIMBUS_DATA_ROOT = previous;
      await rm(root, { recursive: true, force: true });
    });

    async function link() {
      const { store } = createTestDriveStore();
      await store.createShare({
        id: "link",
        token: "token",
        targets: linkTargets(relative),
        createdBy: "user-1",
        createdAt: 0,
        expiresAt: null,
        passwordHash: null,
        downloadCount: 0,
        maxDownloads: 1,
        mode: "view",
      });
      const access = await getAccess(store, "user-1");
      const view = (query: string, cookie = "", signal?: AbortSignal) =>
        VideoRoute.serve(
          new Request("http://localhost/api/share/token/video?" + query, {
            headers: { cookie },
            signal,
          }),
          async () => {
            const share = await store.getShare("token");
            return share
              ? { access, relative, share, held: Effect.succeed(true) }
              : { access, relative, share: null };
          },
          store,
        );
      return {
        view,
        count: async () => (await store.getShare("token"))?.downloadCount,
      };
    }

    test("serves 8-bit AVC and AAC, charges once and refuses a replaced original", async () => {
      const filename = path.join(root, relative);
      const generated = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x120:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=330",
        "-t",
        "9",
        "-pix_fmt",
        "yuv420p10le",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        filename,
      ]);
      expect(generated.exitCode).toBe(0);
      const original = await readFile(filename);
      const { view, count } = await link();
      const response = await view("part=0");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("video/mp4");
      expect(Number(response.headers.get("x-nimbus-duration"))).toBeCloseTo(
        9,
        1,
      );
      const version = response.headers.get("x-nimbus-version");
      const proof = response.headers.get("set-cookie")?.split(";")[0];
      if (!proof || !version)
        throw new Error("Missing counted video proof or file version");
      const input = new Input({
        source: new BufferSource(await response.arrayBuffer()),
        formats: [MP4],
      });
      try {
        expect(await input.getMimeType()).toMatch(
          /avc1\.4d\w+,\s*mp4a\.40\.2/i,
        );
      } finally {
        input.dispose();
      }
      const next = "part=1&v=" + version;
      expect((await view(next)).status).toBe(404);
      expect((await view(next, proof)).status).toBe(200);
      expect(await readFile(filename)).toEqual(original);
      await writeFile(filename, "replacement");
      expect((await view(next, proof)).status).toBe(409);
      expect(await count()).toBe(1);
    });

    test("invalid, cancelled and unreadable segments consume no views", async () => {
      await writeFile(path.join(root, relative), "damaged");
      const { view, count } = await link();
      expect((await view("part=-1")).status).toBe(400);
      expect((await view("part=0", "", AbortSignal.abort())).status).toBe(499);
      expect((await view("part=0")).status).toBe(422);
      expect(await count()).toBe(0);
    });
  },
);
