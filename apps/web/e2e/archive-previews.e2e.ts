import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import yazl from "yazl";
import { client, downloadText, test } from "./helpers";
import { dataRoot } from "./pdf-files";

/** A ZIP of a folder holding a note and a picture's bytes, made in memory. */
async function zip() {
  const archive = new yazl.ZipFile();
  const mtime = new Date("2026-03-04T05:06:07Z");
  archive.addBuffer(Buffer.from("Budget notes\n"), "Design/notes.txt", {
    mtime,
  });
  archive.addBuffer(Buffer.alloc(5000, 7), "Design/Photos/raw.bin", { mtime });
  archive.end();
  const chunks: Buffer[] = [];
  for await (const chunk of archive.outputStream)
    chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** A folder with an archive and a program in it, named uniquely for this test. */
async function files(context: BrowserContext) {
  const folder = `archives-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(path.join(directory, "Design.zip"), await zip());
  await writeFile(
    path.join(directory, "Budget.csv.gz"),
    gzipSync("Item,Cost\nPaper,3\n"),
  );
  await writeFile(
    path.join(directory, "tool.exe"),
    Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100, 0x41)]),
  );
  return { folder, rpc };
}

async function open(page: Page, folder: string, name: string) {
  await page.goto(`/browse/${folder}`);
  await page
    .locator(`[data-entry-name="${name}"]`)
    .filter({ visible: true })
    .click();
  return page.getByRole("dialog", { name, exact: true });
}

test("lists an archive's contents and downloads one entry", async ({
  page,
  context,
}) => {
  const { folder } = await files(context);
  const preview = await open(page, folder, "Design.zip");
  const contents = preview.getByRole("list", { name: "Archive contents" });
  const folders = preview.getByRole("navigation", {
    name: "Folders in the archive",
  });
  // The lone top folder opens straight away.
  await expect(folders).toContainText("Design");
  await expect(contents.getByText("notes.txt")).toBeVisible();
  await expect(contents.getByText("13 B")).toBeVisible();
  await expect(contents.getByText("raw.bin")).toHaveCount(0);
  await contents.getByRole("button", { name: "Photos" }).click();
  await expect(contents.getByText("raw.bin")).toBeVisible();
  await expect(contents.getByText("notes.txt")).toHaveCount(0);
  // A row focused while the dialog still opens leaves the list where it was.
  await expect
    .poll(async () => (await contents.boundingBox())?.x ?? -1)
    .toBeGreaterThanOrEqual(0);
  await expect(preview.getByRole("button", { name: "Close" })).toBeInViewport();
  await expect(contents.getByText("4.9 KB")).toBeVisible();
  await folders.getByRole("button", { name: "Design" }).click();
  await expect(contents.getByRole("button", { name: "Photos" })).toBeFocused();

  // A file opens on its own, with its download.
  await contents.getByRole("button", { name: "notes.txt" }).click();
  await expect(preview.getByText("Budget notes")).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    preview.getByRole("link", { name: "Download notes.txt" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("notes.txt");
  expect(await downloadText(download)).toBe("Budget notes\n");
  await preview.getByRole("button", { name: "Back" }).click();
  // The list comes back in the folder it was left in.
  await expect(contents.getByText("notes.txt")).toBeVisible();
});

test("shows the file a compressed file holds and downloads it decompressed", async ({
  page,
  context,
}) => {
  const { folder } = await files(context);
  const preview = await open(page, folder, "Budget.csv.gz");
  await expect(preview.getByText("Paper,3")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Back" })).toHaveCount(0);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    preview.getByRole("link", { name: "Download Budget.csv" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("Budget.csv");
  expect(await downloadText(download)).toBe("Item,Cost\nPaper,3\n");
});

test("shows a program as what it is, with a hex view of its first bytes", async ({
  page,
  context,
}) => {
  const { folder } = await files(context);
  const preview = await open(page, folder, "tool.exe");
  await expect(preview.getByText("Windows executable")).toBeVisible();
  await expect(preview.getByText(/^102 B · Modified /)).toBeVisible();
  await expect(preview.getByLabel("Hex view")).toContainText("4d 5a 41 41");
  await expect(preview.getByLabel("Hex view")).toContainText("MZAAAA");
});

test("public links list archives and show bytes, preview-only links without downloads", async ({
  browser,
  context,
}) => {
  const { folder, rpc } = await files(context);
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    const viewOnly = await rpc.shares.create.mutate({
      path: `${folder}/Design.zip`,
      expiresAt: null,
      mode: "view",
    });
    await page.goto(`/s/${viewOnly.token}`);
    const contents = page.getByRole("list", { name: "Archive contents" });
    await expect(contents.getByText("notes.txt")).toBeVisible();
    await expect(
      contents.getByRole("link", { name: "Download notes.txt" }),
    ).toHaveCount(0);
    await contents.getByRole("button", { name: "notes.txt" }).click();
    await expect(page.getByText("Budget notes")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Download notes.txt" }),
    ).toHaveCount(0);

    const compressed = await rpc.shares.create.mutate({
      path: `${folder}/Budget.csv.gz`,
      expiresAt: null,
      mode: "view",
    });
    await page.goto(`/s/${compressed.token}`);
    await expect(page.getByText("Paper,3")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Download Budget.csv" }),
    ).toHaveCount(0);

    // A preview-only link names a program but sends none of its bytes.
    const named = await rpc.shares.create.mutate({
      path: `${folder}/tool.exe`,
      expiresAt: null,
      mode: "view",
    });
    await page.goto(`/s/${named.token}`);
    await expect(page.getByText("Windows executable")).toBeVisible();
    await expect(page.getByLabel("Hex view")).toHaveCount(0);

    const program = await rpc.shares.create.mutate({
      path: `${folder}/tool.exe`,
      expiresAt: null,
      maxDownloads: 1,
    });
    // The page asks once for the link's one counted view: a second ask, even after the first
    // was cancelled, could find it used up.
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/api/share/${program.token}/inspect`))
        asked.push(request.url());
    });
    await page.goto(`/s/${program.token}`);
    await expect(page.getByText("Windows executable")).toBeVisible();
    await expect(page.getByLabel("Hex view")).toContainText("4d 5a");
    expect(asked).toHaveLength(1);
    // The hex view was the link's one counted view; the file itself continues it.
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: "Download" }).first().click(),
    ]);
    expect(download.suggestedFilename()).toBe("tool.exe");
  } finally {
    await visitor.close();
  }
});
