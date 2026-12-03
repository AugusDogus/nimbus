import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { client, test } from "./helpers";
import { dataRoot } from "./pdf-files";

/** A folder with a database of two tables and a file named like one that is not. */
async function files(context: BrowserContext) {
  const folder = `databases-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  // Written by Bun's SQLite, which the server runs on: Playwright's Node has none to type.
  execFileSync("bun", [
    "-e",
    `import { Database } from "bun:sqlite";
     const db = new Database(process.argv[1]);
     db.run(\`
       CREATE TABLE items (name TEXT, cost REAL, photo BLOB);
       INSERT INTO items VALUES ('Paper', 3.5, NULL), ('Pens', 2, x'00010203');
       CREATE TABLE people (name TEXT);
       INSERT INTO people VALUES ('Sam'), ('Alex');
     \`);
     db.close();`,
    path.join(directory, "Budget.db"),
  ]);
  await writeFile(path.join(directory, "cache.db"), "Not a database\n");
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

test("shows a database's tables and their first rows", async ({
  page,
  context,
}) => {
  const { folder } = await files(context);
  const preview = await open(page, folder, "Budget.db");
  const items = preview.getByRole("table", { name: "items" });
  await expect(items.getByRole("cell", { name: "Paper" })).toBeVisible();
  await expect(items.getByRole("cell", { name: "3.5" })).toBeVisible();
  await expect(items.getByText("NULL")).toBeVisible();
  await expect(items.getByText("BLOB · 4 B")).toBeVisible();
  await preview
    .getByRole("group", { name: "Tables" })
    .getByRole("button", { name: /people/ })
    .click();
  await expect(
    preview.getByRole("table", { name: "people" }).getByText("Alex"),
  ).toBeVisible();
});

test("shows a file named like a database that is not one as bytes", async ({
  page,
  context,
}) => {
  const { folder } = await files(context);
  const preview = await open(page, folder, "cache.db");
  await expect(preview.getByLabel("Hex view")).toContainText("4e 6f 74 20");
});

test("preview-only links show a database's rows", async ({
  browser,
  context,
}) => {
  const { folder, rpc } = await files(context);
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    const link = await rpc.shares.create.mutate({
      path: `${folder}/Budget.db`,
      expiresAt: null,
      mode: "view",
    });
    await page.goto(`/s/${link.token}`);
    await expect(
      page.getByRole("table", { name: "items" }).getByText("Pens"),
    ).toBeVisible();
    await page
      .getByRole("group", { name: "Tables" })
      .getByRole("button", { name: /people/ })
      .click();
    await expect(
      page.getByRole("table", { name: "people" }).getByText("Sam"),
    ).toBeVisible();
  } finally {
    await visitor.close();
  }
});
