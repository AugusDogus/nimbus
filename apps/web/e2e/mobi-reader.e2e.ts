import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Frame } from "@playwright/test";
import { bookFrame, open, position, shelf, visitorOf } from "./book-shelf";
import { epub } from "./epub-files";
import { test } from "./helpers";
import { mobi, recordStart, withRecords } from "./mobi-files";
import { dataRoot } from "./pdf-files";

declare global {
  interface Window {
    /** Set by the test that closes a book mid-read: holds reads and lists live blob addresses. */
    bookGate?: {
      pending: number;
      hold: () => void;
      release: () => void;
      live: () => string[];
    };
  }
}

test("reads MOBI and AZW3 books in place from their covers and keeps the place", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, {
    "Mill.mobi": await mobi({ chapters: 4 }),
    "Second.azw3": await mobi({
      format: "azw3",
      title: "A Second Book",
      author: "B. Writer",
    }),
  });
  const preview = await open(page, folder, "Mill.mobi");
  const card = preview.locator("[data-book]");
  await expect(
    card.getByRole("heading", { name: "The Mill on the River" }),
  ).toBeVisible();
  await expect(card.getByText("A. Writer", { exact: true })).toBeVisible();
  // The cover the server drew, then the book's own.
  await expect(card.locator("img")).toHaveJSProperty("complete", true);
  expect(
    await card
      .locator("img")
      .evaluate((node) =>
        node instanceof HTMLImageElement ? node.naturalWidth : 0,
      ),
  ).toBeGreaterThan(0);

  // The book was only fetched: nothing is decoded or shown until the reader opens, here by
  // its contents, which a MOBI book takes from the guide its first page names.
  const contents = preview.getByRole("button", {
    name: "Contents",
    exact: true,
  });
  await expect(contents).toBeEnabled();
  await expect(preview.locator("foliate-view")).toHaveCount(0);
  await contents.click();
  await page.getByRole("button", { name: "Chapter 3", exact: true }).click();
  const reader = preview.getByRole("region", { name: "Reading Mill.mobi" });
  await expect(reader).toBeVisible();
  await bookFrame(page, "Paragraph 1 of chapter 3");
  for (let turn = 0; turn < 2; turn++) await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () => Number(await position(page).inputValue()))
    .toBeGreaterThan(0.3);
  await expect(preview).toHaveAccessibleName("Mill.mobi");

  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("details.saveReading") && response.ok(),
  );
  await page.keyboard.press("Escape");
  await expect(reader).toBeHidden();
  await saved;
  await page.reload();
  const reopened = await open(page, folder, "Mill.mobi");
  await reopened.getByRole("button", { name: "Continue reading" }).click();
  await bookFrame(page, "of chapter 3");

  // A KF8 book reads the same way, with its style sheet.
  await page.keyboard.press("Escape");
  await reopened.getByRole("button", { name: "Next file" }).click();
  const second = page.getByRole("dialog", { name: "Second.azw3" });
  await expect(
    second.getByRole("heading", { name: "A Second Book" }),
  ).toBeVisible();
  await second.getByRole("button", { name: "Start reading" }).click();
  const frame = await bookFrame(page, "Paragraph 1 of chapter 1");
  await expect(frame.locator("link[rel=stylesheet]")).toHaveAttribute(
    "href",
    /^blob:/,
  );
  await expect(frame.locator("img").first()).toHaveAttribute("src", /^blob:/);
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () => Number(await position(page).inputValue()))
    .toBeGreaterThan(0);
});

test("a Kindle book larger than the reader opens says so, and offers the download", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, {
    "Atlas.mobi": await mobi({ padding: 65 * 1024 * 1024 }),
  });
  let received = 0;
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      url.pathname === "/api/files/download" &&
      url.searchParams.has("preview")
    )
      received += Number(response.headers()["content-length"] ?? 0);
  });
  const preview = await open(page, folder, "Atlas.mobi");
  await expect(
    preview.getByRole("heading", { name: "The Mill on the River" }),
  ).toBeVisible();
  await expect(preview.getByRole("alert")).toHaveText(
    "This book is larger than the 64 MB the reader opens here. Download it to read it in a book app.",
  );
  await expect(
    preview.getByRole("button", { name: "Start reading" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("link", { name: "Download" }).filter({ visible: true }),
  ).not.toHaveCount(0);
  // Refused from the size the first range stated, before the rest was asked for.
  await page.waitForTimeout(500);
  expect(received).toBeGreaterThan(0);
  expect(received).toBeLessThan(1024 * 1024);
});

test("a MOBI book whose text is larger than the reader decodes says so once asked, and offers the download", async ({
  page,
  context,
}) => {
  const line = "<p>A line of a very long book.</p>";
  const { folder } = await shelf(context, {
    "Endless.mobi": await mobi({
      chapters: 1,
      firstChapter: line.repeat(Math.ceil((33 * 1024 * 1024) / line.length)),
    }),
  });
  const preview = await open(page, folder, "Endless.mobi");
  await preview.getByRole("button", { name: "Start reading" }).click();
  await expect(preview.getByRole("alert")).toHaveText(
    "This book's text is larger than the 32 MB the reader opens here. Download it to read it in a book app.",
  );
  await expect(
    preview.getByRole("button", { name: "Start reading" }),
  ).toBeDisabled();
  await expect(
    preview.getByRole("region", { name: "Reading Endless.mobi" }),
  ).toBeHidden();
});

test("an AZW3 preview closed while a picture is still being read leaves none of the book's addresses", async ({
  page,
  context,
}) => {
  const book = await mobi({ format: "azw3" });
  const firstImage = new DataView(book.buffer, book.byteOffset).getUint32(
    recordStart(book, 0) + 108,
  );
  const pictureBytes =
    recordStart(book, firstImage + 1) - recordStart(book, firstImage);
  const { folder } = await shelf(context, { "Mill.azw3": book });
  // Every blob address the page makes and revokes, and reads of the picture's size held at a
  // gate until the test lets them go.
  await page.addInitScript((held: number) => {
    const live = new Map<string, string>();
    let release = () => {};
    let opened = Promise.resolve();
    const gate = {
      closed: false,
      pending: 0,
      hold() {
        gate.closed = true;
        opened = new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      release() {
        gate.closed = false;
        release();
      },
      live: () => [...live.values()],
    };
    window.bookGate = gate;
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => {
      const address = create(object);
      live.set(address, object instanceof Blob ? object.type : "media");
      return address;
    };
    URL.revokeObjectURL = (address: string) => {
      live.delete(address);
      revoke(address);
    };
    const arrayBuffer = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (gate.closed && this.size === held) {
        gate.pending += 1;
        await opened;
      }
      return arrayBuffer.call(this);
    };
  }, pictureBytes);
  const preview = await open(page, folder, "Mill.azw3");
  await page.evaluate(() => window.bookGate?.hold());
  await preview.getByRole("button", { name: "Start reading" }).click();
  await expect
    .poll(() => page.evaluate(() => window.bookGate?.pending ?? 0))
    .toBeGreaterThan(0);
  // Stop reading, then close the preview, while the first page's picture is still being read.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await page.evaluate(() => window.bookGate?.release());
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.bookGate?.live())).toEqual([]);
});

test("a copy-protected book shows its card and says why it cannot be opened, never loading it", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, {
    "Locked.azw3": await mobi({
      format: "azw3",
      title: "A Locked Book",
      encryption: 2,
    }),
  });
  const loaded: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/files/download" &&
      url.searchParams.has("preview")
    )
      loaded.push(request.url());
  });
  const preview = await open(page, folder, "Locked.azw3");
  const card = preview.locator("[data-book]");
  await expect(
    card.getByRole("heading", { name: "A Locked Book" }),
  ).toBeVisible();
  await expect(card.getByText("A. Writer", { exact: true })).toBeVisible();
  await expect(
    card.getByText(
      "This book is copy-protected, so it can't be opened here. Download it to read it in an app that holds its license.",
      { exact: true },
    ),
  ).toBeVisible();
  // Its cover is readable, and drawn by the server.
  await expect
    .poll(() =>
      card
        .locator("img")
        .evaluate((node) =>
          node instanceof HTMLImageElement ? node.naturalWidth : 0,
        ),
    )
    .toBeGreaterThan(0);
  await expect(
    preview.getByRole("button", { name: "Start reading" }),
  ).toHaveCount(0);
  await expect(
    preview.getByRole("region", { name: "Reading Locked.azw3" }),
  ).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(loaded).toEqual([]);
});

test("a view-only link with one view reads a Kindle book without spending another", async ({
  browser,
  context,
}) => {
  // Larger than the first request's 64 KB, so the rest comes from a second range.
  const { folder, rpc } = await shelf(context, {
    "Mill.azw3": await mobi({ format: "azw3", padding: 256 * 1024 }),
  });
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Mill.azw3`,
    expiresAt: null,
    maxDownloads: 1,
    mode: "view",
  });
  const visitor = await visitorOf(browser);
  const late = await visitorOf(browser);
  try {
    const page = await visitor.newPage();
    const requested: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        url.pathname === `/api/share/${token}` &&
        url.searchParams.has("preview")
      )
        requested.push(request.headers()["range"] ?? "whole");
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
    // The first range was the counted view; the rest continued it.
    expect(requested).toEqual([
      "bytes=0-65535",
      expect.stringMatching(/^bytes=65536-\d+$/),
    ]);
    expect(
      (await late.request.get(`/api/share/${token}?path=&preview=1`)).status(),
    ).toBe(404);
  } finally {
    await visitor.close();
    await late.close();
  }
});

test("a copy-protected book on a view-only link says why without offering a download, spending no view", async ({
  browser,
  context,
}) => {
  const { folder, rpc } = await shelf(context, {
    "Locked.mobi": await mobi({ title: "A Locked Book", encryption: 2 }),
  });
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Locked.mobi`,
    expiresAt: null,
    maxDownloads: 1,
    mode: "view",
  });
  const visitor = await visitorOf(browser);
  try {
    const page = await visitor.newPage();
    await page.goto(`/s/${token}`);
    await expect(
      page.getByRole("heading", { name: "A Locked Book" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "This book is copy-protected, so it can't be opened here.",
        {
          exact: true,
        },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Start reading" }),
    ).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(
      (await rpc.shares.list.query()).flatMap((share) =>
        share.kind === "managed" && share.token === token
          ? [share.downloadCount]
          : [],
      )[0],
    ).toBe(0);
  } finally {
    await visitor.close();
  }
});

for (const [name, replacement] of [
  ["Mill.azw3", () => mobi({ format: "azw3", encryption: 2 })],
  ["Mill.epub", () => epub({ chapters: 2 })],
] as const)
  test(`a view-only ${name.slice(-4).toUpperCase()} book replaced after its page opened fails its first request, spending no view`, async ({
    browser,
    context,
  }) => {
    const { folder, rpc } = await shelf(context, {
      [name]: name.endsWith(".epub")
        ? await epub()
        : await mobi({ format: "azw3" }),
    });
    const { token } = await rpc.shares.create.mutate({
      path: `${folder}/${name}`,
      expiresAt: null,
      maxDownloads: 1,
      mode: "view",
    });
    const file = path.join(await dataRoot(), folder, name);
    const visitor = await visitorOf(browser);
    try {
      const page = await visitor.newPage();
      const firsts: { ifMatch: string | undefined }[] = [];
      // The book is replaced between the page reading its facts and the reader's first range.
      await page.route(
        (url) =>
          url.pathname === `/api/share/${token}` &&
          url.searchParams.has("preview"),
        async (route) => {
          firsts.push({ ifMatch: route.request().headers()["if-match"] });
          await writeFile(file, await replacement());
          await route.continue();
        },
      );
      await page.goto(`/s/${token}`);
      await expect(page.locator("[data-book]").getByRole("alert")).toHaveText(
        "This book changed after this page opened. Reload the page to read the new version.",
      );
      expect(firsts).toEqual([{ ifMatch: expect.stringMatching(/^"/) }]);
      expect(
        (await rpc.shares.list.query()).flatMap((share) =>
          share.kind === "managed" && share.token === token
            ? [share.downloadCount]
            : [],
        )[0],
      ).toBe(0);
    } finally {
      await visitor.close();
    }
  });

/** `book` with an EXTH header that claims more records than it holds, so no title is read. */
const damagedExth = (book: Uint8Array) =>
  withRecords(book, (records) => {
    const [record0] = records;
    if (record0) new DataView(record0.buffer).setUint32(16 + 264 + 8, 0xffff);
    return records;
  });

test("a view-only link to a book with damaged headers spends no view on its card, and a protected one never", async ({
  browser,
  context,
}) => {
  const { folder, rpc } = await shelf(context, {
    "Locked.mobi": damagedExth(await mobi({ encryption: 2 })),
    "Damaged.mobi": damagedExth(await mobi()),
  });
  const visitor = await visitorOf(browser);
  try {
    for (const name of ["Locked.mobi", "Damaged.mobi"]) {
      const { token } = await rpc.shares.create.mutate({
        path: `${folder}/${name}`,
        expiresAt: null,
        maxDownloads: 1,
        mode: "view",
      });
      const page = await visitor.newPage();
      await page.goto(`/s/${token}`);
      // Its title is unread: the card names the file.
      await expect(
        page.locator("[data-book]").getByRole("heading", { name }),
      ).toBeVisible();
      const start = page.getByRole("button", { name: "Start reading" });
      if (name === "Locked.mobi") {
        await expect(
          page.getByText(
            "This book is copy-protected, so it can't be opened here.",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(start).toHaveCount(0);
      } else await expect(start).toBeEnabled();
      await page.waitForTimeout(500);
      expect(
        (await rpc.shares.list.query()).flatMap((share) =>
          share.kind === "managed" && share.token === token
            ? [share.downloadCount]
            : [],
        )[0],
      ).toBe(0);
      await page.close();
    }
  } finally {
    await visitor.close();
  }
});

test("a book with damaged headers loads nothing until asked, also by its contents", async ({
  page,
  context,
}) => {
  const { folder } = await shelf(context, {
    "Damaged.mobi": damagedExth(await mobi({ chapters: 4 })),
  });
  const loaded: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/files/download" &&
      url.searchParams.has("preview")
    )
      loaded.push(request.headers()["range"] ?? "whole");
  });
  const preview = await open(page, folder, "Damaged.mobi");
  const card = preview.locator("[data-book]");
  await expect(
    card.getByRole("heading", { name: "Damaged.mobi" }),
  ).toBeVisible();
  // Its protection is unknown, so nothing loads before it is asked for, by either button.
  await expect(
    preview.getByRole("button", { name: "Start reading" }),
  ).toBeEnabled();
  const contents = preview.getByRole("button", {
    name: "Contents",
    exact: true,
  });
  await expect(contents).toBeEnabled();
  await page.waitForTimeout(500);
  expect(loaded).toEqual([]);
  // Asked by its contents, it loads, and the contents say why the reader cannot open it.
  await contents.click();
  const sheet = page.getByRole("dialog", { name: "Contents" });
  await expect(sheet.getByRole("alert")).toHaveText(
    "This book could not be opened: it may be damaged or in a form the reader does not support.",
  );
  expect(loaded).toEqual(["bytes=0-65535"]);
});

const remote = "http://remote.nimbus.test";
/** Markup a hostile book puts on its first page. */
const hostile = `
<p id="script-check">Script check</p>
<script>parent.document.body.dataset.bookScript = "ran"; document.getElementById("script-check").textContent = "Script ran";</script>
<script src="${remote}/script.js"></script>
<img src="${remote}/remote.png" alt="Remote picture"/>
<img src="missing.png" onerror="parent.document.body.dataset.bookHandler = 'error'" alt="Broken picture"/>
<p id="handler" onclick="parent.document.body.dataset.bookHandler = 'click'">Press this line</p>
<p><a id="outside" href="${remote}/page">An outside link</a></p>
<iframe src="${remote}/frame"></iframe>
<form action="${remote}/form"><p>A form's text</p><button type="submit" id="send">Send</button></form>
<meta http-equiv="refresh" content="0;url=${remote}/refresh"/>
<base href="${remote}/"/>
<div style="background-image: url(${remote}/style.png)">Styled block</div>
<style>p { background-image: url("${remote}/sheet.png"); } @import "${remote}/import.css";</style>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10" onload="parent.document.body.dataset.bookHandler = 'svg'"><a id="inside" xlink:href="kindle:embed:0001?mime=Text/HTML"><image href="${remote}/svg.png" width="10" height="10"/></a></svg>
`;

/** The text of every style sheet `frame`'s document applies, read from the page holding it. */
const sheetsOf = async (frame: Frame) =>
  (await frame.frameElement()).evaluate((node) =>
    node instanceof HTMLIFrameElement
      ? [...(node.contentDocument?.styleSheets ?? [])]
          .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
          .join("\n")
      : "",
  );

for (const format of ["mobi", "azw3"] as const)
  test(`a ${format.toUpperCase()} book's scripts, handlers, forms, frames, styles and outside addresses never run or load`, async ({
    page,
    context,
  }) => {
    const name = `Hostile.${format}`;
    const { folder } = await shelf(context, {
      [name]: await mobi({
        format,
        firstChapter: hostile,
        css: `p { background-image: url("${remote}/flow.png"); } @import "${remote}/flow.css"; h1 { color: rgb(1, 2, 3); }`,
      }),
    });
    const reached: string[] = [];
    await context.route(`${remote}/**`, async (route) => {
      reached.push(route.request().url());
      await route.fulfill({ status: 204 });
    });
    const popups: string[] = [];
    page.on("popup", (popup) => popups.push(popup.url()));
    const preview = await open(page, folder, name);
    await preview.getByRole("button", { name: "Start reading" }).click();
    const frame = await bookFrame(page, "Script check");
    await expect(frame.locator("#script-check")).toHaveText("Script check");
    await expect(frame.getByText("A form's text")).toBeVisible();
    await expect(
      frame.locator("script, iframe, form, base, meta[http-equiv=refresh]"),
    ).toHaveCount(0);
    await expect(frame.locator("[onclick], [onerror], [onload]")).toHaveCount(
      0,
    );
    await expect(frame.locator("img[src^='http']")).toHaveCount(0);
    // A link to one of the book's own resources leads nowhere.
    expect(
      await (
        await frame.frameElement()
      ).evaluate((node) => {
        const inside =
          node instanceof HTMLIFrameElement
            ? node.contentDocument?.getElementById("inside")
            : null;
        return [
          inside?.getAttribute("href"),
          inside?.getAttributeNS("http://www.w3.org/1999/xlink", "href"),
        ];
      }),
    ).toEqual([null, null]);
    const policy = await frame
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute("content");
    expect(policy).toContain("script-src 'none'");
    expect(policy).toContain("img-src blob: data:");
    const sheets = await sheetsOf(frame);
    expect(sheets).not.toContain(remote);
    if (format === "azw3") expect(sheets).toContain("rgb(1, 2, 3)");

    await frame.locator("#handler").click();
    const outside = frame.locator("#outside");
    await expect(outside).not.toHaveAttribute("href");
    await expect(outside).toHaveAttribute("data-book-href", `${remote}/page`);
    await outside.click();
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
    const sandboxes: (string | null)[] = [];
    for (const each of page.frames())
      if (each.url().startsWith("blob:"))
        sandboxes.push(
          await (await each.frameElement()).getAttribute("sandbox"),
        );
    expect(sandboxes.length).toBeGreaterThan(0);
    expect(sandboxes.every((sandbox) => sandbox === "allow-same-origin")).toBe(
      true,
    );
  });
