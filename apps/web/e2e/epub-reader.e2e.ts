import { randomBytes } from "node:crypto";
import { readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Frame } from "@playwright/test";
import type { Zippable } from "fflate";
import { bookFrame, open, position, shelf, visitorOf } from "./book-shelf";
import { chapterPage, epub } from "./epub-files";
import { test } from "./helpers";
import { dataRoot } from "./pdf-files";

test("reads a book in place from its cover, keeps the place and still changes files", async ({
  page,
  context,
  isMobile,
}) => {
  const { folder } = await shelf(context, {
    "Mill.epub": await epub({ chapters: 4 }),
    "Second.epub": await epub({ title: "A Second Book", author: "B. Writer" }),
  });
  const preview = await open(page, folder, "Mill.epub");
  const card = preview.locator("[data-book]");
  const title = card.getByRole("heading", {
    name: "The Mill on the River",
  });
  await expect(title).toBeVisible();
  await expect(card.getByText("A. Writer", { exact: true })).toBeVisible();
  const start = preview.getByRole("button", { name: "Start reading" });
  const contents = preview.getByRole("button", {
    name: "Contents",
    exact: true,
  });
  // The card has its final layout before the book's bytes arrive, and keeps it after.
  // (Within a pixel: the dialog's own opening spring may still be settling.)
  const before = await title.boundingBox();
  await expect(contents).toBeEnabled();
  const after = await title.boundingBox();
  // The book was only fetched: nothing is decoded or shown until the reader opens.
  await expect(preview.locator("foliate-view")).toHaveCount(0);
  for (const side of ["x", "y", "width", "height"] as const)
    expect(
      Math.abs((after?.[side] ?? 0) - (before?.[side] ?? -9)),
    ).toBeLessThan(1);
  if (!isMobile) {
    const details = page.getByRole("complementary", { name: "File details" });
    if (!(await details.getByText("A. Writer").isVisible()))
      await page.keyboard.press("i");
    await expect(details.getByText("The Mill on the River")).toBeVisible();
    await expect(details.getByText("A. Writer")).toBeVisible();
  }

  await start.click();
  await expect(preview.locator("foliate-view")).toHaveCount(1);
  const reader = preview.getByRole("region", { name: "Reading Mill.epub" });
  await expect(reader).toBeVisible();
  await bookFrame(page, "Paragraph 1 of chapter 1");
  await expect(reader.getByText("Chapter 1", { exact: true })).toBeVisible();
  // Arrow keys turn pages while reading, not files.
  for (let turn = 0; turn < 3; turn++) await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () => Number(await position(page).inputValue()))
    .toBeGreaterThan(0);
  await expect(preview).toHaveAccessibleName("Mill.epub");
  await reader.getByRole("button", { name: "Next page" }).click();

  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("details.saveReading") && response.ok(),
  );
  await reader.getByRole("button", { name: "Stop reading" }).click();
  await expect(reader).toBeHidden();
  await expect(
    preview.getByRole("button", { name: "Continue reading" }),
  ).toBeFocused();
  await expect(card.getByText(/^\d+% read · Chapter 1$/)).toBeVisible();

  // The place is saved for this account: it is there after a reload.
  await saved;
  await page.reload();
  const reopened = await open(page, folder, "Mill.epub");
  await expect(
    reopened.getByRole("button", { name: "Continue reading" }),
  ).toBeVisible();

  // Contents from the cover starts reading at the chapter chosen.
  await preview.getByRole("button", { name: "Contents", exact: true }).click();
  await page.getByRole("button", { name: "Chapter 3", exact: true }).click();
  await bookFrame(page, "Paragraph 1 of chapter 3");
  await expect(reader.getByText("Chapter 3", { exact: true })).toBeVisible();

  // The header's file buttons still change files, and stop reading.
  await preview.getByRole("button", { name: "Next file" }).click();
  const second = page.getByRole("dialog", { name: "Second.epub" });
  await expect(
    second.getByRole("heading", { name: "A Second Book" }),
  ).toBeVisible();
  await expect(
    second.getByRole("button", { name: "Start reading" }),
  ).toBeVisible();
  await expect(
    second.getByRole("region", { name: "Reading Second.epub" }),
  ).toBeHidden();
  // Swapping books leaves the next one ready, with no errors from the one closed.
  await expect(
    second.getByRole("button", { name: "Contents", exact: true }),
  ).toBeEnabled();
  // The arrow keys change files again once reading stopped. (The last file's Next button,
  // now disabled, gave up focus, so focus returns to the preview first.)
  await second.getByRole("heading", { name: "A Second Book" }).click();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("dialog", { name: "Mill.epub" })).toBeVisible();
});

test("a book opened again without reloading the page continues where reading stopped", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, {
    "Mill.epub": await epub({ chapters: 4 }),
  });
  const preview = await open(page, folder, "Mill.epub");
  const reader = preview.getByRole("region", { name: "Reading Mill.epub" });
  await preview.getByRole("button", { name: "Contents", exact: true }).click();
  await page.getByRole("button", { name: "Chapter 3", exact: true }).click();
  await bookFrame(page, "Paragraph 1 of chapter 3");
  await expect(reader.getByText("Chapter 3", { exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Stop reading" }).click();
  await expect(reader).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();

  await page
    .locator('[data-entry-name="Mill.epub"]')
    .filter({ visible: true })
    .click();
  await preview.getByRole("button", { name: "Continue reading" }).click();
  await bookFrame(page, "Paragraph 1 of chapter 3");
  await expect(reader.getByText("Chapter 3", { exact: true })).toBeVisible();
});

test("Escape leaves full screen, then stops reading, then closes the preview", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, { "Mill.epub": await epub() });
  const preview = await open(page, folder, "Mill.epub");
  await preview.getByRole("button", { name: "Start reading" }).click();
  const reader = preview.getByRole("region", { name: "Reading Mill.epub" });
  await bookFrame(page, "Paragraph 1 of chapter 1");
  await reader.getByRole("button", { name: "Full screen" }).click();
  const leave = reader
    .getByRole("button", { name: "Leave full screen" })
    .last();
  await expect(leave).toBeVisible();
  const box = await reader.boundingBox();
  const viewport = page.viewportSize();
  expect(box?.width).toBe(viewport?.width);
  expect(box?.height).toBe(viewport?.height);

  await page.keyboard.press("Escape");
  await expect(
    reader.getByRole("button", { name: "Full screen" }),
  ).toBeVisible();
  await expect(reader).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reader).toBeHidden();
  await expect(preview).toBeVisible();
  await expect(
    preview.getByRole("button", { name: /^(Start|Continue) reading$/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
});

test("opens a large illustrated book from byte ranges, not the whole file", async ({
  page,
  context,
}) => {
  // Pictures that do not compress, in the last chapter: about 12 MB the first page never needs.
  const pictures: Zippable = {};
  for (let index = 0; index < 6; index++)
    pictures[`OEBPS/images/plate-${index}.png`] = [
      new Uint8Array(randomBytes(2 * 1024 * 1024)),
      { level: 0 },
    ];
  const book = await epub({ chapters: 2, extra: pictures });
  expect(book.byteLength).toBeGreaterThan(12 * 1024 * 1024);
  const { folder } = await shelf(context, { "Plates.epub": book });
  let received = 0;
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      url.pathname === "/api/files/download" &&
      url.searchParams.has("preview")
    )
      received += Number(response.headers()["content-length"] ?? 0);
  });
  const preview = await open(page, folder, "Plates.epub");
  await preview.getByRole("button", { name: "Start reading" }).click();
  await bookFrame(page, "Paragraph 1 of chapter 1");
  expect(received).toBeGreaterThan(0);
  expect(received).toBeLessThan(2 * 1024 * 1024);
});

test("a view-only link with one view reads the book without spending another", async ({
  browser,
  context,
}) => {
  // Larger than the first request's 64 KB, so its pages come from later ranges.
  const { folder, rpc } = await shelf(context, {
    "Mill.epub": await epub({
      chapters: 3,
      extra: {
        "OEBPS/images/plate.png": [
          new Uint8Array(randomBytes(256 * 1024)),
          { level: 0 },
        ],
      },
    }),
  });
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Mill.epub`,
    expiresAt: null,
    maxDownloads: 1,
    mode: "view",
  });
  const visitor = await visitorOf(browser);
  const late = await visitorOf(browser);
  try {
    const page = await visitor.newPage();
    const counted: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        url.pathname === `/api/share/${token}` &&
        url.searchParams.has("preview")
      )
        counted.push(request.headers()["range"] ?? "whole");
    });
    await page.goto(`/s/${token}`);
    await expect(
      page.getByRole("heading", { name: "The Mill on the River" }),
    ).toBeVisible();
    await expect(page.getByText("Preview only")).toBeVisible();
    await expect(page.getByRole("link", { name: "Download" })).toHaveCount(0);
    await page.getByRole("button", { name: "Start reading" }).click();
    await bookFrame(page, "Paragraph 1 of chapter 1");
    await page.keyboard.press("ArrowRight");
    await page
      .getByRole("button", { name: "Contents", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "Chapter 3", exact: true }).click();
    await bookFrame(page, "Paragraph 1 of chapter 3");
    // Every range after the first continued its one counted view.
    expect(counted.length).toBeGreaterThan(1);
    expect(counted.every((range) => range.startsWith("bytes="))).toBe(true);
    // The link's one view is spent: another visitor finds it used up.
    expect(
      (await late.request.get(`/api/share/${token}?path=&preview=1`)).status(),
    ).toBe(404);
  } finally {
    await visitor.close();
    await late.close();
  }
});

test("a range of a book replaced with the same size and time fails before spending a view", async ({
  browser,
  context,
}) => {
  const { folder, rpc } = await shelf(context, {
    "Mill.epub": await epub(),
  });
  const file = path.join(await dataRoot(), folder, "Mill.epub");
  // A whole second, which the replacement can be given back exactly.
  const time = 1_700_000_000;
  await utimes(file, time, time);
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Mill.epub`,
    expiresAt: null,
    maxDownloads: 2,
    mode: "view",
  });
  const views = async () =>
    (await rpc.shares.list.query()).flatMap((share) =>
      share.kind === "managed" && share.token === token
        ? [share.downloadCount]
        : [],
    )[0];
  const visitor = await visitorOf(browser);
  try {
    const book = `/api/share/${token}?path=&preview=1`;
    const opened = await visitor.request.get(book, {
      headers: { range: "bytes=-1024" },
    });
    expect(opened.status()).toBe(206);
    const etag = opened.headers()["etag"] ?? "";
    expect(await views()).toBe(1);
    // New content, given the old size and modification time.
    const bytes = await readFile(file);
    bytes[bytes.byteLength - 2048] ^= 0xff;
    await writeFile(file, bytes);
    await utimes(file, time, time);
    const stale = await visitor.request.get(book, {
      headers: { range: "bytes=0-1023", "if-range": etag, "if-match": etag },
    });
    expect(stale.status()).toBe(412);
    expect(await views()).toBe(1);
  } finally {
    await visitor.close();
  }
});

test("a book's scripts, handlers, forms, frames and outside addresses never run or load", async ({
  page,
  context,
}) => {
  const remote = "http://remote.nimbus.test";
  const firstChapter = `
<p id="script-check">Script check</p>
<script>parent.document.body.dataset.bookScript = "ran"; document.getElementById("script-check").textContent = "Script ran";</script>
<script src="${remote}/script.js"></script>
<img src="${remote}/remote.png" alt="Remote picture"/>
<img src="missing.png" onerror="parent.document.body.dataset.bookHandler = 'error'" alt="Broken picture"/>
<p id="handler" onclick="parent.document.body.dataset.bookHandler = 'click'">Press this line</p>
<p><a id="outside" href="${remote}/page">An outside link</a></p>
<p><a id="split" href="java&#9;script:parent.document.body.dataset.bookScript = 'ran'">A split address</a></p>
<p><a id="missing" href="missing.xhtml">A page the book does not have</a></p>
<p><a id="next" href="chapter-2.xhtml#top">The next chapter</a></p>
<img src="missing.png" usemap="#map" alt="A map" width="10" height="10"/>
<map name="map"><area id="area" shape="rect" coords="0,0,10,10" href="${remote}/area"/></map>
<iframe src="${remote}/frame"></iframe>
<form action="${remote}/form"><p>A form's text</p><button type="submit" id="send">Send</button></form>
<meta http-equiv="refresh" content="0;url=${remote}/refresh"/>
<base href="${remote}/"/>
<div style="background-image: url(${remote}/style.png)">Styled block</div>
<style>p { background-image: url("${remote}/sheet.png"); } @import "${remote}/import.css";</style>
<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="parent.document.body.dataset.bookHandler = 'svg'"><image href="${remote}/svg.png" width="10" height="10"/></svg>
`;
  const { folder } = await shelf(context, {
    "Hostile.epub": await epub({ firstChapter }),
  });
  const reached: string[] = [];
  await context.route(`${remote}/**`, async (route) => {
    reached.push(route.request().url());
    await route.fulfill({ status: 204 });
  });
  const popups: string[] = [];
  page.on("popup", (popup) => popups.push(popup.url()));
  const preview = await open(page, folder, "Hostile.epub");
  await preview.getByRole("button", { name: "Start reading" }).click();
  const frame = await bookFrame(page, "Script check");
  await expect(frame.locator("#script-check")).toHaveText("Script check");
  await expect(frame.getByText("A form's text")).toBeVisible();
  await expect(
    frame.locator("script, iframe, form, base, meta[http-equiv=refresh]"),
  ).toHaveCount(0);
  await expect(frame.locator("[onclick], [onerror], [onload]")).toHaveCount(0);
  await expect(frame.locator("img[src^='http']")).toHaveCount(0);
  const policy = await frame
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute("content");
  expect(policy).toContain("script-src 'none'");
  expect(policy).toContain("img-src blob: data:");

  await frame.locator("#handler").click();
  const outside = frame.locator("#outside");
  await expect(outside).not.toHaveAttribute("href");
  await expect(outside).toHaveAttribute("data-book-href", `${remote}/page`);
  await outside.click();
  // Only in-book destinations stay links; image maps never navigate.
  await expect(frame.locator("#split")).not.toHaveAttribute("href");
  await expect(frame.locator("#missing")).not.toHaveAttribute("href");
  await expect(frame.locator("#missing")).toHaveAttribute(
    "data-book-href",
    "missing.xhtml",
  );
  await expect(frame.locator("#next")).toHaveAttribute(
    "href",
    "chapter-2.xhtml#top",
  );
  await expect(frame.locator("#area")).not.toHaveAttribute("href");
  await expect(frame.locator("#area")).toHaveAttribute(
    "data-book-href",
    `${remote}/area`,
  );
  await page.waitForTimeout(500);
  expect(
    await page.evaluate(() => ({ ...document.body.dataset })),
  ).not.toMatchObject({ bookScript: expect.anything() });
  expect(
    await page.evaluate(() => document.body.dataset.bookHandler),
  ).toBeUndefined();
  expect(reached).toEqual([]);
  expect(popups).toEqual([]);
  expect(frame.url()).toMatch(/^blob:/);
  // Every frame the reader made is sandboxed without scripts.
  const sandboxes: (string | null)[] = [];
  for (const each of page.frames())
    if (each.url().startsWith("blob:"))
      sandboxes.push(await (await each.frameElement()).getAttribute("sandbox"));
  expect(sandboxes.length).toBeGreaterThan(0);
  expect(sandboxes.every((sandbox) => sandbox === "allow-same-origin")).toBe(
    true,
  );
});

test("every page the book declares is cleaned and given the book's policy, whatever its type", async ({
  page,
  context,
}) => {
  const remote = "http://remote.nimbus.test";
  const hostile = `<script>parent.document.body.dataset.bookScript = "ran";</script><img src="${remote}/typed.png" alt="Remote picture"/>`;
  const { folder } = await shelf(context, {
    "Typed.epub": await epub({
      chapters: 1,
      pages: [
        {
          title: "Typed chapter",
          href: "text/typed.xhtml",
          type: "Application/XHTML+xml; charset=utf-8",
          content: chapterPage("Typed chapter", `<p>Typed text</p>${hostile}`),
        },
        {
          title: "Picture chapter",
          href: "text/picture.svg",
          type: "image/svg+xml",
          content: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text x="10" y="50">Picture text</text><image href="${remote}/svg.png" width="10" height="10"/></svg>`,
        },
        {
          title: "Raw chapter",
          href: "text/raw.xml",
          type: "application/xml",
          content: chapterPage("Raw chapter", `<p>Raw text</p>${hostile}`),
        },
      ],
    }),
  });
  const reached: string[] = [];
  await context.route(`${remote}/**`, async (route) => {
    reached.push(route.request().url());
    await route.fulfill({ status: 204 });
  });
  const preview = await open(page, folder, "Typed.epub");
  await preview.getByRole("button", { name: "Start reading" }).click();
  const reader = preview.getByRole("region", { name: "Reading Typed.epub" });
  await bookFrame(page, "Paragraph 1 of chapter 1");
  const chapter = async (title: string) => {
    await page
      .getByRole("button", { name: "Contents", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: title, exact: true }).click();
    await expect(reader.getByText(title, { exact: true })).toBeVisible();
  };
  const policyOf = (frame: Frame) =>
    frame
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute("content");

  await chapter("Typed chapter");
  const typed = await bookFrame(page, "Typed text");
  await expect(typed.locator("script")).toHaveCount(0);
  await expect(typed.locator("img[src^='http']")).toHaveCount(0);
  expect(await policyOf(typed)).toContain("script-src 'none'");

  await chapter("Picture chapter");
  const picture = await bookFrame(page, "Picture text");
  expect(await policyOf(picture)).toContain("img-src blob: data:");
  await expect(picture.locator(`image[href^='http']`)).toHaveCount(0);

  // A page of a type the reader does not show as a page shows nothing, not its raw bytes.
  await chapter("Raw chapter");
  await page.waitForTimeout(500);
  for (const frame of page.frames()) {
    if (!frame.url().startsWith("blob:")) continue;
    const shown = await (
      await frame.frameElement()
    ).evaluate((node) =>
      node instanceof HTMLIFrameElement
        ? (node.contentDocument?.documentElement?.textContent ?? "")
        : "",
    );
    expect(shown).not.toContain("Raw text");
  }
  expect(
    await page.evaluate(() => document.body.dataset.bookScript),
  ).toBeUndefined();
  expect(reached).toEqual([]);
});
