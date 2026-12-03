import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type FrameLocator, type Page } from "@playwright/test";
import { zipSync } from "fflate";
import sharp from "sharp";
import { chooseView, client, origin, test } from "./helpers";
import { doc, docx, odp, odt, ppt, pptx, rtf, workbook } from "./office-files";
import { dataRoot } from "./pdf-files";

async function docxFolder(context: Parameters<typeof client>[0]) {
  const folder = `docx-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  await writeFile(
    path.join(await dataRoot(), folder, "Budget.docx"),
    await docx(),
  );
  return { folder, rpc };
}

/** Every request the page makes that leaves the app: none may. */
function outsideRequests(page: Page) {
  const outside: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    // The app's own blob: and data: URLs stay in the browser.
    if (/^(https?|wss?|ftp):/.test(url) && !url.startsWith(origin))
      outside.push(url);
  });
  return outside;
}

/** The document reads as selectable text, shows its picture, and follows nothing outside. */
async function expectDocument(frame: FrameLocator) {
  await expect(frame.getByText("Quarterly budget review")).toBeVisible();
  await expect(frame.getByText("Design", { exact: true })).toBeVisible();
  const pictures = frame.locator("img");
  // The linked picture is dropped: only the embedded one shows.
  await expect(pictures).toHaveCount(1);
  await expect
    .poll(() =>
      pictures.evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(400);
  const link = frame.getByText("Budget notes");
  await expect(link).toBeVisible();
  expect(
    await link.evaluate(
      (element) => element.closest("a")?.getAttribute("href") ?? null,
    ),
  ).toBeNull();
  // Narrower than a page, as on a phone, the text reflows rather than scrolling sideways.
  const { width, overflow } = await frame.locator("body").evaluate(() => ({
    width: innerWidth,
    overflow: document.documentElement.scrollWidth - innerWidth,
  }));
  if (width <= 720) expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * Calibri's stand-in, loaded from the app although the frame's origin is opaque. Checked in a
 * context without the tests' extra request headers: those make the browser ask first, as no
 * visitor's browser does for a font.
 */
async function expectCalibri(frame: FrameLocator) {
  await expect
    .poll(() =>
      frame
        .locator("body")
        .evaluate(async () =>
          [...(await document.fonts.ready)].some(
            (face) =>
              face.family.replaceAll('"', "") === "Calibri" &&
              face.status === "loaded",
          ),
        ),
    )
    .toBe(true);
}

test("a Word document previews as text in a frame that runs and fetches nothing", async ({
  page,
  context,
}) => {
  const { folder } = await docxFolder(context);
  const served = await context.request.get(
    `/api/files/download?preview=1&path=${encodeURIComponent(`${folder}/Budget.docx`)}`,
  );
  expect(served.headers()["content-type"]).toBe(
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  expect(served.headers()["content-security-policy"]).toContain("sandbox");
  const outside = outsideRequests(page);
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="Budget.docx"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", {
    name: "Budget.docx",
    exact: true,
  });
  const frame = preview.locator('iframe[title="Preview of Budget.docx"]');
  await expect(frame).toHaveAttribute("sandbox", "");
  await expectDocument(frame.contentFrame());
  expect(outside).toEqual([]);
});

test("a preview-only link shows a Word document, and after its password too", async ({
  context,
  browser,
}) => {
  const { folder, rpc } = await docxFolder(context);
  const viewOnly = await rpc.shares.create.mutate({
    path: `${folder}/Budget.docx`,
    expiresAt: null,
    mode: "view",
  });
  const locked = await rpc.shares.create.mutate({
    path: `${folder}/Budget.docx`,
    expiresAt: null,
    password: "link-password-42",
  });
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: {},
  });
  try {
    const page = await visitor.newPage();
    const outside = outsideRequests(page);
    await page.goto(`/s/${viewOnly.token}`);
    await expect(page.getByText("Preview only", { exact: true })).toBeVisible();
    await expectDocument(
      page.locator('iframe[title="Preview of Budget.docx"]').contentFrame(),
    );
    await expectCalibri(
      page.locator('iframe[title="Preview of Budget.docx"]').contentFrame(),
    );
    expect(outside).toEqual([]);

    await page.goto(`/s/${locked.token}`);
    await page.getByLabel("Password", { exact: true }).fill("link-password-42");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expectDocument(
      page.locator('iframe[title="Preview of Budget.docx"]').contentFrame(),
    );
  } finally {
    await visitor.close();
  }
});

test("a Word document that cannot be read says so and can still be downloaded", async ({
  page,
  context,
}) => {
  const { folder } = await docxFolder(context);
  await writeFile(
    path.join(await dataRoot(), folder, "Notes.docx"),
    "not a document",
  );
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="Notes.docx"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "Notes.docx", exact: true });
  await expect(
    preview.getByText("This document could not be read. It may be damaged."),
  ).toBeVisible();
  await expect(
    preview.getByRole("link", { name: "Download", exact: true }),
  ).toBeVisible();
});

test("spreadsheets preview as tables of their cells, one button per sheet", async ({
  page,
  context,
  isMobile,
}) => {
  const { folder } = await docxFolder(context);
  for (const format of isMobile
    ? (["xlsx"] as const)
    : (["xlsx", "ods", "xls"] as const)) {
    const name = `Budget.${format}`;
    await writeFile(
      path.join(await dataRoot(), folder, name),
      workbook(format),
    );
    await page.goto(`/browse/${folder}`);
    await page
      .locator(`[data-entry-name="${name}"]`)
      .filter({ visible: true })
      .click();
    const preview = page.getByRole("dialog", { name, exact: true });
    await expect(
      preview.getByRole("cell", { name: "Design", exact: true }),
    ).toBeVisible();
    await expect(
      preview.getByRole("cell", { name: "10400", exact: true }),
    ).toBeVisible();
    await expect(
      preview.getByRole("columnheader", { name: "C", exact: true }),
    ).toBeVisible();
    await preview.getByRole("button", { name: "Notes", exact: true }).click();
    await expect(
      preview.getByRole("cell", { name: "Checked by Sam" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("a preview-only link shows a spreadsheet", async ({
  context,
  browser,
}) => {
  const { folder, rpc } = await docxFolder(context);
  await writeFile(
    path.join(await dataRoot(), folder, "Budget.xlsx"),
    workbook("xlsx"),
  );
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Budget.xlsx`,
    expiresAt: null,
    mode: "view",
  });
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    await page.goto(`/s/${token}`);
    await expect(
      page.getByRole("cell", { name: "Design", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await expect(
      page.getByRole("cell", { name: "Checked by Sam" }),
    ).toBeVisible();
  } finally {
    await visitor.close();
  }
});

test("slides and OpenDocument text preview as their text and pictures in order", async ({
  page,
  context,
  isMobile,
}) => {
  const { folder } = await docxFolder(context);
  const files = isMobile
    ? ([["Deck.pptx", pptx]] as const)
    : ([
        ["Deck.pptx", pptx],
        ["Deck.odp", odp],
        ["Notes.odt", odt],
      ] as const);
  for (const [name, make] of files) {
    await writeFile(path.join(await dataRoot(), folder, name), await make());
    await page.goto(`/browse/${folder}`);
    await page
      .locator(`[data-entry-name="${name}"]`)
      .filter({ visible: true })
      .click();
    const preview = page.getByRole("dialog", { name, exact: true });
    await expect(
      preview.getByRole("heading", { name: "Quarterly budget review" }),
    ).toBeVisible();
    await expect(preview.getByText("Design came in under plan")).toBeVisible();
    await expect(preview.getByRole("cell", { name: "10,400" })).toBeVisible();
    const picture = preview.locator("img[src^='blob:']");
    await expect(picture).toHaveCount(1);
    await expect
      .poll(() =>
        picture.evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(400);
    if (name !== "Notes.odt")
      await expect(
        preview.getByRole("region", { name: "Slide 2" }),
      ).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("RTF documents preview as their text and pictures", async ({
  page,
  context,
}) => {
  const { folder } = await docxFolder(context);
  await writeFile(
    path.join(await dataRoot(), folder, "Notes.rtf"),
    await rtf(),
  );
  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="Notes.rtf"]')
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name: "Notes.rtf", exact: true });
  await expect(preview.getByText("Quarterly budget review")).toBeVisible();
  await expect(preview.getByText("Design came in under plan.")).toBeVisible();
  const picture = preview.locator("img[src^='blob:']");
  await expect
    .poll(() =>
      picture.evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(400);
});

test("Word and PowerPoint 97-2003 files preview as their text", async ({
  page,
  context,
}) => {
  const { folder } = await docxFolder(context);
  const directory = path.join(await dataRoot(), folder);
  await writeFile(
    path.join(directory, "Notes.doc"),
    doc("Quarterly budget\rDesign came in under plan.\r"),
  );
  await writeFile(path.join(directory, "Deck.ppt"), ppt());
  for (const [name, expected] of [
    ["Notes.doc", "Design came in under plan."],
    ["Deck.ppt", "Box text"],
  ] as const) {
    await page.goto(`/browse/${folder}`);
    await page
      .locator(`[data-entry-name="${name}"]`)
      .filter({ visible: true })
      .click();
    const preview = page.getByRole("dialog", { name, exact: true });
    await expect(preview.getByText(expected)).toBeVisible();
    await expect(
      preview.getByText("Text only. Formatting and pictures are not shown."),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("preview-only and password links show a Word 97-2003 document's text", async ({
  context,
  browser,
}) => {
  const { folder, rpc } = await docxFolder(context);
  await writeFile(
    path.join(await dataRoot(), folder, "Notes.doc"),
    doc("Quarterly budget\r"),
  );
  const viewOnly = await rpc.shares.create.mutate({
    path: `${folder}/Notes.doc`,
    expiresAt: null,
    mode: "view",
  });
  const locked = await rpc.shares.create.mutate({
    path: `${folder}/Notes.doc`,
    expiresAt: null,
    password: "link-password-42",
  });
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    await page.goto(`/s/${viewOnly.token}`);
    await expect(page.getByText("Quarterly budget")).toBeVisible();
    await page.goto(`/s/${locked.token}`);
    await page.getByLabel("Password", { exact: true }).fill("link-password-42");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.getByText("Quarterly budget")).toBeVisible();
  } finally {
    await visitor.close();
  }
});

test("a preview-only link shows slides", async ({ context, browser }) => {
  const { folder, rpc } = await docxFolder(context);
  await writeFile(
    path.join(await dataRoot(), folder, "Deck.pptx"),
    await pptx(),
  );
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/Deck.pptx`,
    expiresAt: null,
    mode: "view",
  });
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    const outside = outsideRequests(page);
    await page.goto(`/s/${token}`);
    await expect(page.getByRole("region", { name: "Slide 2" })).toBeVisible();
    await expect(page.getByText("Design came in under plan")).toBeVisible();
    expect(outside).toEqual([]);
  } finally {
    await visitor.close();
  }
});

test("office packages show their own thumbnail in the grid, and an icon without one", async ({
  page,
  context,
  isMobile,
}) => {
  const { folder } = await docxFolder(context);
  const thumbnail = await sharp({
    create: { width: 160, height: 120, channels: 3, background: "#3366cc" },
  })
    .jpeg()
    .toBuffer();
  await writeFile(
    path.join(await dataRoot(), folder, "Deck.pptx"),
    zipSync({
      "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
      "docProps/thumbnail.jpeg": new Uint8Array(thumbnail),
    }),
  );
  const url = (name: string) =>
    `/api/files/thumbnail?path=${encodeURIComponent(`${folder}/${name}`)}`;
  const drawn = await context.request.get(url("Deck.pptx"));
  expect(drawn.headers()["content-type"]).toBe("image/webp");
  expect((await context.request.get(url("Budget.docx"))).status()).toBe(404);

  await page.goto(`/browse/${folder}`);
  await chooseView(page, "Grid view", isMobile);
  const card = (name: string) =>
    page.locator(`[data-entry-name="${name}"]`).filter({ visible: true });
  await expect
    .poll(() =>
      card("Deck.pptx")
        .locator('img[src*="/thumbnail?"]')
        .evaluate(
          (element) =>
            element instanceof HTMLImageElement && element.naturalWidth,
        ),
    )
    .toBe(160);
  await expect(
    card("Budget.docx").locator('img[src*="/thumbnail?"]'),
  ).toHaveCount(0);
  await chooseView(page, "List view", isMobile);
});
