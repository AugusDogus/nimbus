import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { z } from "zod";
import { client, port, test, chooseView } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

test("shows audio duration before the player receives bytes and reuses a hover preload", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `audio-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  expect(
    spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=65:sample_rate=8000",
      path.join(await dataRoot(), folder, "book.wav"),
    ]).status,
  ).toBe(0);
  const release = Promise.withResolvers<void>();
  const bytes = /\/api\/files\/download\?.*book\.wav/;
  const media = /\/api\/trpc\/[^?]*details\.media/;
  let reads = 0;
  let queries = 0;
  await page.route(bytes, async (route) => {
    reads++;
    await release.promise;
    await route.continue();
  });
  page.on("request", (request) => {
    if (media.test(request.url())) queries++;
  });
  await page.goto(`/browse/${folder}`);
  const row = page.locator('[data-entry-name="book.wav"]:visible');
  const player = page.getByRole("group", { name: "Audio player" });
  try {
    if (!isMobile) {
      const warmed = page.waitForRequest(bytes);
      await row.hover();
      await warmed;
      await expect(player).toHaveCount(0);
    }
    await row.click();
    await expect(player.getByText("1:05", { exact: true })).toBeVisible();
    await expect.poll(() => reads).toBe(1);
    expect(queries).toBe(1);
    await expect(
      player.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
  } finally {
    release.resolve();
  }
  await player.getByRole("button", { name: "Play", exact: true }).click();
  await expect(
    player.getByRole("slider", { name: "Playback position" }),
  ).not.toHaveAttribute("aria-valuetext", "0:00");
  await player.getByRole("button", { name: "Pause" }).click();
  await player.getByLabel("Playback speed").selectOption("1.5");
  await player.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(player.getByRole("button", { name: "Unmute" })).toBeVisible();
  await player.getByRole("slider", { name: "Playback position" }).press("Home");
  await expect(player.getByText("0:00", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(player).toHaveCount(0);
});

test("steps through a folder's previews and renders text formats", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `previews-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(
    path.join(directory, "a-table.csv"),
    'city,count\nOslo,3\n"Rome, IT",5\n',
  );
  await writeFile(path.join(directory, "b-config.json"), '{"enabled":true}');
  await writeFile(path.join(directory, "c-notes.txt"), "Plain notes");
  await writeFile(
    path.join(directory, "d-readme.md"),
    "# Release notes\n\n- [x] shipped\n\n[unsafe](javascript:alert(1)) <img src=x onerror=alert(1)>\n",
  );
  await writeFile(
    path.join(directory, "e-main.ts"),
    "export const answer: number = 42; // comment\n",
  );
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="a-table.csv"]')
    .filter({ visible: true })
    .click();
  let preview = page.getByRole("dialog", { name: "a-table.csv", exact: true });
  await expect(
    preview.getByRole("columnheader", { name: "city" }),
  ).toBeVisible();
  await expect(preview.getByRole("cell", { name: "Rome, IT" })).toBeVisible();
  await expect(preview.getByText("1 of 5")).toBeVisible();
  await expect(
    preview.getByRole("button", { name: "Previous file" }),
  ).toBeDisabled();
  if (isMobile)
    await preview.getByRole("button", { name: "Next file" }).click();
  else await page.keyboard.press("ArrowRight");
  preview = page.getByRole("dialog", { name: "b-config.json", exact: true });
  await expect(preview).toContainText('"enabled"');
  await preview.getByRole("button", { name: "Next file" }).click();
  preview = page.getByRole("dialog", { name: "c-notes.txt", exact: true });
  await expect(preview.locator("pre")).toHaveText("Plain notes");
  await preview.getByRole("button", { name: "Next file" }).click();
  preview = page.getByRole("dialog", { name: "d-readme.md", exact: true });
  await expect(
    preview.getByRole("heading", { name: "Release notes" }),
  ).toBeVisible();
  await expect(preview.getByRole("checkbox")).toBeChecked();
  await expect(preview.locator("img")).toHaveCount(0);
  await expect(preview.locator('a[href^="javascript"]')).toHaveCount(0);
  await expect(preview.getByText("unsafe", { exact: true })).toBeVisible();
  await preview.getByRole("button", { name: "Show source" }).click();
  await expect(preview).toContainText("# Release notes");
  await preview.getByRole("button", { name: "Next file" }).click();
  preview = page.getByRole("dialog", { name: "e-main.ts", exact: true });
  await expect(preview.locator("pre")).toHaveText(
    "export const answer: number = 42; // comment\n",
  );
  // Colors are painted as CSS Custom Highlights, not as elements per token.
  await expect
    .poll(() =>
      page.evaluate(() => CSS.highlights.get("nimbus-code-keyword")?.size ?? 0),
    )
    .toBeGreaterThan(0);
  await expect(preview.locator("pre span")).toHaveCount(0);
  await expect(
    preview.getByRole("button", { name: "Next file" }),
  ).toBeDisabled();
  await preview.getByRole("button", { name: "Previous file" }).click();
  await expect(
    page.getByRole("dialog", { name: "d-readme.md", exact: true }),
  ).toBeVisible();
});

test("a listing with files loads the preview's code before any preview opens", async ({
  page,
  context,
}) => {
  const folder = `preload-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "note.txt"), "x");
  const previewCode = page.waitForRequest((request) =>
    /preview-dialog-body/.test(request.url()),
  );
  await page.goto(`/browse/${folder}`);
  await expect(
    page.locator('[data-entry-name="note.txt"]').filter({ visible: true }),
  ).toBeVisible();
  await previewCode;
});

test("edits text files and refuses to overwrite a concurrent change", async ({
  page,
  context,
}) => {
  const folder = `editing-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const file = path.join(await dataRoot(), folder, "todo.txt");
  await writeFile(file, "first draft");
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="todo.txt"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "todo.txt", exact: true });
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  // Focus moves into the text, and back to Edit when the editor closes.
  await expect(
    preview.getByRole("textbox", { name: "File contents" }),
  ).toBeFocused();
  await preview
    .getByRole("textbox", { name: "File contents" })
    .fill("second draft");
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.locator("pre")).toHaveText("second draft");
  await expect(
    preview.getByRole("button", { name: "Edit", exact: true }),
  ).toBeFocused();
  expect(await readFile(file, "utf8")).toBe("second draft");

  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  await writeFile(file, "changed in another app");
  await preview
    .getByRole("textbox", { name: "File contents" })
    .fill("my overwrite");
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.getByRole("alert")).toContainText(
    "changed after you started editing",
  );
  await expect(
    preview.getByRole("textbox", { name: "File contents" }),
  ).toHaveValue("my overwrite");
  expect(await readFile(file, "utf8")).toBe("changed in another app");
});

test("keeps an edit tied to the version it started from after the tab regains focus", async ({
  page,
  context,
}) => {
  const folder = `editing-focus-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const file = path.join(await dataRoot(), folder, "notes.txt");
  await writeFile(file, "original");
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="notes.txt"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "notes.txt", exact: true });
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = preview.getByRole("textbox", { name: "File contents" });
  await editor.fill("my edits");
  // Someone else saves, and the tab regains focus, which refetches stale queries.
  await writeFile(file, "their change");
  // Before the fix this refetch replaced the version the save checked against.
  const refetched = page
    .waitForResponse(
      (response) =>
        response.url().includes("/api/files/download") &&
        response.request().method() === "GET",
      { timeout: 3_000 },
    )
    .catch(() => null);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
  );
  await refetched;
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.getByRole("alert")).toContainText(
    "changed after you started editing",
  );
  await expect(editor).toHaveValue("my edits");
  expect(await readFile(file, "utf8")).toBe("their change");

  // Overwriting is an explicit choice, and the replaced text stays in the version history.
  await preview
    .getByRole("button", { name: "Overwrite with my edits", exact: true })
    .click();
  await expect(preview.locator("pre")).toHaveText("my edits");
  expect(await readFile(file, "utf8")).toBe("my edits");

  // Discarding instead shows the file as it is now.
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill("discard me");
  await writeFile(file, "newest");
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.getByRole("alert")).toContainText(
    "changed after you started editing",
  );
  await preview
    .getByRole("button", { name: "Discard my edits", exact: true })
    .click();
  await expect(preview.locator("pre")).toHaveText("newest");
  expect(await readFile(file, "utf8")).toBe("newest");
});

test("shows text that is not UTF-8 as read-only", async ({ page, context }) => {
  const folder = `editing-latin1-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
  await writeFile(path.join(await dataRoot(), folder, "legacy.txt"), bytes);
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="legacy.txt"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "legacy.txt", exact: true });
  await expect(preview.getByText("This file is not UTF-8 text")).toBeVisible();
  await expect(
    preview.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(0);
});

test("an empty text file says so and can still be edited", async ({
  page,
  context,
}) => {
  const folder = `editing-empty-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "blank.txt"), "");
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="blank.txt"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "blank.txt", exact: true });
  await expect(preview.getByText("This file is empty")).toBeVisible();
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  await preview.getByRole("textbox", { name: "File contents" }).fill("hello");
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.locator("pre")).toHaveText("hello");
  await expect(preview.getByText("This file is empty")).toHaveCount(0);
});

test("keeps text typed while a save is in flight", async ({
  page,
  context,
}) => {
  const folder = `editing-inflight-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const file = path.join(await dataRoot(), folder, "draft.txt");
  await writeFile(file, "a");
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="draft.txt"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "draft.txt", exact: true });
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = preview.getByRole("textbox", { name: "File contents" });
  await editor.fill("ab");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/files/content?**", async (route) => {
    await held;
    await route.continue();
  });
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await editor.press("End");
  await editor.pressSequentially("c");
  release();
  await expect.poll(() => readFile(file, "utf8")).toBe("ab");
  // The editor stays open with the newer text, still unsaved.
  await expect(editor).toHaveValue("abc");
  await page.unroute("**/api/files/content?**");
  await preview.getByRole("button", { name: "Save", exact: true }).click();
  await expect(preview.locator("pre")).toHaveText("abc");
  expect(await readFile(file, "utf8")).toBe("abc");
});

test("serves cached thumbnails that revalidate and work on public links", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const folder = `thumbnails-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const image = path.join(await dataRoot(), folder, "photo.png");
  await sharp({
    create: { width: 640, height: 320, channels: 3, background: "#4477aa" },
  })
    .png()
    .toFile(image);
  const url = `/api/files/thumbnail?path=${encodeURIComponent(`${folder}/photo.png`)}`;
  const first = await context.request.get(url);
  expect(first.status()).toBe(200);
  expect(first.headers()["content-type"]).toBe("image/webp");
  expect(first.headers()["cache-control"]).toBe("private, no-cache");
  const etag = first.headers()["etag"];
  expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
  expect(await sharp(await first.body()).metadata()).toMatchObject({
    width: 256,
    height: 128,
  });
  expect(
    (
      await context.request.get(url, { headers: { "If-None-Match": etag } })
    ).status(),
  ).toBe(304);

  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  expect((await anonymous.request.get(url)).status()).toBe(401);
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
  });
  const shared = await anonymous.request.get(
    `/api/share/${token}/thumbnail?path=photo.png`,
  );
  expect(shared.status()).toBe(200);
  expect(
    (
      await anonymous.request.get(
        `/api/share/${token}/thumbnail?path=../outside.png`,
      )
    ).status(),
  ).toBeGreaterThanOrEqual(400);
  // A password-protected link's thumbnails load once it is unlocked.
  const locked = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
    password: "thumbnail-pass-42",
  });
  const lockedURL = `/api/share/${locked.token}/thumbnail?path=photo.png`;
  expect((await anonymous.request.get(lockedURL)).status()).toBe(401);
  expect(
    (
      await anonymous.request.post(`/api/share/${locked.token}`, {
        data: { password: "thumbnail-pass-42" },
      })
    ).status(),
  ).toBe(200);
  expect((await anonymous.request.get(lockedURL)).status()).toBe(200);
  await anonymous.close();

  await page.goto(`/browse/${folder}`);
  await chooseView(page, "Grid view", isMobile);
  const thumbnail = page
    .locator('[data-entry-name="photo.png"] img')
    .filter({ visible: true });
  await expect(thumbnail).toBeVisible();
  await expect
    .poll(() =>
      thumbnail.evaluate(
        (element) =>
          element instanceof HTMLImageElement &&
          element.complete &&
          element.naturalWidth,
      ),
    )
    .toBe(256);
  await chooseView(page, "List view", isMobile);
  await expect
    .poll(async () => (await rpc.prefs.get.query()).view)
    .toBe("list");
});

test("keeps the preview the size it opened at, through a video's playback and to the next file", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `steady-preview-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  const video = (name: string, size: string) =>
    expect(
      spawnSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${size}:rate=10:duration=3`,
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        path.join(directory, name),
      ]).status,
    ).toBe(0);
  video("a-wide.webm", "640x360");
  await sharp({
    create: { width: 300, height: 600, channels: 3, background: "#aa7744" },
  })
    .png()
    .toFile(path.join(directory, "b-tall.png"));
  video("c-tall.webm", "360x640");
  await page.goto(`/browse/${folder}`);
  // Every frame from the click on: the dialog's size and the media's, as laid out.
  await page.evaluate(() => {
    const samples: string[] = [];
    Object.assign(window, { previewSamples: samples });
    const frame = () => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      const media = dialog?.querySelector<HTMLElement>(
        "[data-preview-stage], video, img",
      );
      if (dialog)
        samples.push(
          `dialog ${dialog.offsetWidth}x${dialog.offsetHeight}, media ${media?.offsetWidth}x${media?.offsetHeight}`,
        );
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  const samples = () =>
    page.evaluate(() =>
      "previewSamples" in window && Array.isArray(window.previewSamples)
        ? window.previewSamples.map(String)
        : [],
    );
  // Until playback can start: enough of the video for its first frames.
  const playable = (name: string) =>
    page.waitForFunction((title) => {
      const dialog = document.querySelector('[role="dialog"]');
      const video = dialog?.querySelector("video");
      return (
        dialog?.querySelector("h2")?.textContent === title &&
        video instanceof HTMLVideoElement &&
        video.readyState >= 3
      );
    }, name);
  await page
    .locator('[data-entry-name="a-wide.webm"]')
    .filter({ visible: true })
    .click();
  await playable("a-wide.webm");
  // The arrow keys step on from a video too: its controls do not take them when it opens.
  if (isMobile) await page.getByRole("button", { name: "Next file" }).click();
  else await page.keyboard.press("ArrowRight");
  const image = page
    .getByRole("dialog", { name: "b-tall.png", exact: true })
    .getByRole("img", { name: "b-tall.png" });
  await expect
    .poll(() =>
      image.evaluate(
        (element) => element instanceof HTMLImageElement && element.complete,
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Next file" }).click();
  await playable("c-tall.webm");
  const seen = await samples();
  expect(seen.length).toBeGreaterThan(10);
  expect([...new Set(seen)]).toEqual([seen[0]]);
  // The poster stands in at the video's own proportions, so playback starts without a change.
  const shapes = await page
    .getByRole("dialog", { name: "c-tall.webm", exact: true })
    .locator("video")
    .evaluate(async (element) => {
      if (!(element instanceof HTMLVideoElement) || !element.poster)
        return null;
      const poster = new Image();
      poster.src = element.poster;
      await poster.decode();
      return {
        poster: poster.naturalWidth / poster.naturalHeight,
        video: element.videoWidth / element.videoHeight,
      };
    });
  expect(shapes?.poster).toBeCloseTo(shapes?.video ?? 0, 2);
});

test("the editor says the same limits as the server: open up to 1 MB, save up to 5 MB", async ({
  page,
  context,
}) => {
  const folder = `editing-limits-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(path.join(directory, "big.txt"), "x".repeat(1024 * 1024 + 1));
  await writeFile(path.join(directory, "small.txt"), "small");
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="big.txt"]')
    .filter({ visible: true })
    .click();
  const big = page.getByRole("dialog", { name: "big.txt", exact: true });
  await expect(
    big.getByText("Files up to 1 MB can be edited here."),
  ).toBeVisible();
  await expect(
    big.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page
    .locator('[data-entry-name="small.txt"]')
    .filter({ visible: true })
    .click();
  const small = page.getByRole("dialog", { name: "small.txt", exact: true });
  await small.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = small.getByRole("textbox", { name: "File contents" });
  await editor.evaluate((element) => {
    if (!(element instanceof HTMLTextAreaElement)) return;
    // React tracks the value; set it through the native setter so the change registers.
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(element, "y".repeat(5 * 1024 * 1024 + 1));
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let saved = false;
  page.on("request", (request) => {
    if (request.url().includes("/api/files/content")) saved = true;
  });
  await small.getByRole("button", { name: "Save", exact: true }).click();
  await expect(small.getByRole("alert")).toContainText(
    "Edited files can be at most 5 MB",
  );
  expect(saved).toBe(false);
  expect(await readFile(path.join(directory, "small.txt"), "utf8")).toBe(
    "small",
  );
});

test("audiobooks show artwork and chapters and sync the listener's place across devices", async ({
  page,
  context,
  browser,
  account,
}) => {
  const folder = `chapters-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  const cover = path.join(directory, "cover.jpg");
  const tags = path.join(directory, "tags.txt");
  await sharp({
    create: { width: 240, height: 240, channels: 3, background: "#246" },
  })
    .jpeg()
    .toFile(cover);
  await writeFile(
    tags,
    `;FFMETADATA1
title=Winter Trail
artist=Ada
[CHAPTER]
TIMEBASE=1/1000
START=0
END=30000
title=The beginning
[CHAPTER]
TIMEBASE=1/1000
START=30000
END=65000
title=Home
`,
  );
  const file = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=65:sample_rate=8000",
    "-i",
    cover,
    "-i",
    tags,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-map_metadata",
    "2",
    "-map_chapters",
    "2",
    "-c:a",
    "libmp3lame",
    "-c:v",
    "copy",
    "-disposition:v",
    "attached_pic",
    path.join(directory, "winter.mp3"),
  ]);
  expect(file.status, file.stderr.toString()).toBe(0);
  const open = async (device: typeof page) => {
    await device.goto(`/browse/${folder}`);
    await device.locator('[data-entry-name="winter.mp3"]:visible').click();
    const player = device.getByRole("group", { name: "Audio player" });
    await expect(
      player.getByRole("button", { name: "Add bookmark" }),
    ).toBeVisible();
    return player;
  };
  const player = await open(page);
  await expect(
    player.getByRole("heading", { name: "Winter Trail" }),
  ).toBeVisible();
  await expect(player.getByText("Ada")).toBeVisible();
  await expect
    .poll(() =>
      player
        .locator("img")
        .evaluate(
          (image) =>
            image instanceof HTMLImageElement && image.naturalWidth > 0,
        ),
    )
    .toBe(true);
  await expect(player.getByText("Chapter 1 of 2")).toBeVisible();
  await expect(
    player.getByRole("button", { name: "Add bookmark" }),
  ).toBeEnabled();
  await player.getByRole("button", { name: "Chapters", exact: true }).click();
  await player.getByRole("button", { name: /Home.*0:35/ }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession?.metadata?.title))
    .toBe("Home");
  expect(
    await player.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await expect(player.getByText("Chapter 2 of 2")).toBeVisible();
  await expect(
    player.getByRole("button", { name: /Home.*0:35/ }),
  ).toHaveAttribute("aria-current", "true");
  await player.getByRole("button", { name: "Add bookmark" }).click();
  await player.getByLabel("Playback speed").selectOption("1.5");
  const position = player.getByRole("slider", { name: "Playback position" });
  await player.getByRole("button", { name: "Back 15 seconds" }).click();
  await expect(position).toHaveAttribute("aria-valuetext", "0:15");
  await player.getByRole("button", { name: "Forward 15 seconds" }).click();
  await expect(position).toHaveAttribute("aria-valuetext", "0:30");
  await player.getByRole("button", { name: "Previous chapter" }).click();
  await player.getByLabel("Sleep timer").selectOption("chapter");
  await player.getByRole("button", { name: "Play", exact: true }).click();
  await expect(player.getByRole("button", { name: "Pause" })).toBeVisible();
  await player.getByRole("button", { name: "Next chapter" }).click();
  await expect(player.getByLabel("Sleep timer")).toHaveValue("off");
  await expect(
    player.getByRole("button", { name: "Play", exact: true }),
  ).toBeVisible();
  await player.getByRole("button", { name: "Forward 15 seconds" }).click();
  await expect(position).toHaveAttribute("aria-valuetext", "0:45");
  await page.keyboard.press("Escape");
  await expect(player).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession?.metadata))
    .toBeNull();
  const other = await browser.newContext({
    storageState: account.storageState,
  });
  try {
    const device = await other.newPage();
    const resumed = await open(device);
    await expect(resumed.getByLabel("Playback speed")).toHaveValue("1.5");
    await expect(
      resumed.getByRole("slider", { name: "Playback position" }),
    ).toHaveAttribute("aria-valuetext", "0:45");
    const stale = await open(page);
    await expect(stale.getByLabel("Playback speed")).toHaveValue("1.5");
    await resumed.getByRole("button", { name: /Bookmarks/ }).click();
    const saved = device.waitForResponse(
      (response) =>
        response.url().includes("details.saveListening") && response.ok(),
    );
    await resumed.getByRole("button", { name: /^0:30 Home/ }).click();
    await expect(
      resumed.getByRole("slider", { name: "Playback position" }),
    ).toHaveAttribute("aria-valuetext", "0:30");
    await saved;
    await stale.getByRole("button", { name: "Back 15 seconds" }).click();
    await expect(stale.getByRole("status")).toContainText("changed elsewhere");
    await resumed
      .getByRole("button", { name: "Remove bookmark at 0:30" })
      .click();
    await resumed.getByRole("button", { name: "Undo" }).click();
    await expect(
      resumed.getByRole("button", { name: "Remove bookmark at 0:30" }),
    ).toBeVisible();
  } finally {
    await other.close();
  }
});

test("plays High 10 video in compatibility mode across boundaries and seeks", async ({
  page,
  context,
  isMobile,
}) => {
  if (isMobile)
    await page.addInitScript(() => {
      Object.defineProperty(window, "VideoEncoder", { value: undefined });
    });
  const folder = `high10-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const file = path.join(await dataRoot(), folder, "movie.mp4");
  expect(
    spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=sample_rate=44100",
      "-t",
      "23",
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
      file,
    ]).status,
  ).toBe(0);
  const parts: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/files/video")
      parts.push(url.searchParams.get("part") ?? "");
  });
  await page.goto(`/browse/${folder}`);
  await page.locator('[data-entry-name="movie.mp4"]:visible').click();
  await expect(
    page.getByRole("button", { name: "Play original" }),
  ).toBeVisible();
  const video = page.locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  expect(parts).toEqual(isMobile ? ["0"] : []);
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.currentTime = 5.8;
    await v.play();
  });
  const clock = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect.poll(clock).toBeGreaterThan(6.7);
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 20;
  });
  await expect.poll(clock).toBeGreaterThan(20.3);
  if (isMobile) expect(parts).toContain("3");
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 1;
  });
  await expect.poll(clock).toBeLessThan(5);
  await expect.poll(clock).toBeGreaterThan(1.3);
  expect(
    await video.evaluate((v: HTMLVideoElement) => {
      const ctx = document.createElement("canvas").getContext("2d");
      if (!ctx) return false;
      ctx.drawImage(v, 0, 0, 16, 16);
      return ctx
        .getImageData(0, 0, 16, 16)
        .data.some((value, i) => i % 4 !== 3 && value > 100);
    }),
  ).toBe(true);
  if (isMobile) expect(parts.length).toBeLessThan(10);
  else expect(parts).toEqual([]);
});

test("a shared native video stays original until compatibility mode is selected", async ({
  page,
  context,
}) => {
  const rpc = await client(context);
  const folder = `native-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  const filename = "native.mp4";
  expect(
    spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x120:rate=15:duration=15",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-threads",
      "2",
      path.join(await dataRoot(), folder, filename),
    ]).status,
  ).toBe(0);
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/${filename}`,
    expiresAt: null,
    maxDownloads: 1,
    mode: "view",
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "VideoEncoder", { value: undefined });
  });
  await page.goto(`/s/${token}`);
  const player = page.locator("video");
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(1);
  await player.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 9;
  });
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.seeking))
    .toBe(false);
  const converted = page.waitForResponse((res) =>
    res.url().includes(`/api/share/${token}/video?`),
  );
  await page.getByRole("button", { name: "Compatibility mode" }).click();
  const segment = await converted;
  expect(segment.status()).toBe(200);
  expect(new URL(segment.url()).searchParams.get("part")).toBe("1");
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(3);
  expect(
    await player.evaluate((v: HTMLVideoElement) => v.currentTime),
  ).toBeCloseTo(9);
  await page.getByRole("button", { name: "Play original" }).click();
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeCloseTo(9);
});
