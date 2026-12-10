import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type Locator } from "@playwright/test";
import { z } from "zod";
import { client, port, test } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

/**
 * What a result's name marks, as it shows it: in pieces, the name shortened in the middle, which
 * draws its tail before its head and its head with the places it can break.
 */
const nameMarks = (result: Locator) =>
  result.locator("[data-file-name]").evaluateAll((names) =>
    names
      .flatMap((name) => [
        ...name.querySelectorAll(":scope > [aria-hidden] > :nth-child(2) mark"),
        ...name.querySelectorAll(":scope > [aria-hidden] > :first-child mark"),
      ])
      .map((mark) => mark.getAttribute("data-text") ?? "")
      .join("")
      .replace(/[\u00AD\u200B\u2060]/gu, "")
      .replace(/\u00A0/gu, " "),
  );

test("suggests matches while typing and keeps the index current", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `search-${token}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder, "nested");
  await mkdir(directory);
  await writeFile(
    path.join(directory, `quarterly-${token}.txt`),
    "Quarterly numbers",
  );
  await page.goto("/");
  const box = page.getByRole("combobox", { name: "Search files" });
  await box.fill(`quarterly-${token}`);
  const suggestions = page.getByRole("listbox", { name: "Search suggestions" });
  const option = suggestions.getByRole("option", {
    name: new RegExp(`quarterly-${token}\\.txt`),
  });
  // Watcher events reach the index asynchronously.
  await expect(async () => {
    await box.fill("");
    await box.fill(`quarterly-${token}`);
    await expect(option).toBeVisible({ timeout: 2_000 });
  }).toPass();
  // Where it is, as the breadcrumb names it.
  await expect(option).toContainText(`Files / ${folder} / nested`);
  await box.press("ArrowDown");
  await expect(option).toHaveAttribute("aria-selected", "true");
  await box.press("Enter");
  const preview = page.getByRole("dialog", {
    name: `quarterly-${token}.txt`,
    exact: true,
  });
  await expect(preview.locator("pre")).toHaveText("Quarterly numbers");
  await preview.getByRole("button", { name: "Close", exact: true }).click();

  await box.fill(token);
  await box.press("Enter");
  await expect(page).toHaveURL(`/search?q=${token}`);
  const row = page
    .locator(`[data-entry-path="${folder}/nested/quarterly-${token}.txt"]`)
    .filter({ visible: true });
  await expect(row).toContainText(`Files / ${folder} / nested`);
  await expect(
    page.locator(`[data-entry-path="${folder}"]`).filter({ visible: true }),
  ).toBeVisible();
});

test("finds words across folders and loads every match", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `layers-${token}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const year = path.join(await dataRoot(), folder, "2024");
  await mkdir(year);
  for (let i = 0; i < 205; i++)
    await writeFile(path.join(year, `invoice-${token}-${i}.txt`), "x");

  await page.goto("/");
  const box = page.getByRole("combobox", { name: "Search files" });
  const suggestions = page.getByRole("listbox", { name: "Search suggestions" });
  // The year is only in the folder; the token only in the names.
  const first = suggestions.getByRole("option", {
    name: new RegExp(`invoice-${token}-\\d+\\.txt`),
  });
  await expect(async () => {
    await box.fill("");
    await box.fill(`2024 ${token}`);
    await expect(first.first()).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await expect.poll(() => nameMarks(first.first())).toBe(token);
  await expect(first.first().locator("mark").last()).toHaveText("2024");
  // The files, and the 2024 folder itself: its name holds the year, its parent the token.
  await expect(
    suggestions.getByRole("option", { name: /Show all 206 results/ }),
  ).toBeVisible();

  await box.press("Enter");
  const status = page.getByRole("status").filter({ hasText: "matches" });
  await expect(status).toHaveText("Showing 200 of 206 matches.");
  await page.getByRole("button", { name: "Show 6 more", exact: true }).click();
  await expect(status).toHaveText("206 matches.");
});

test("finds names with a typo under a separate heading", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `typo-${token}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const word = `zephyrine${token.replace(/\d/g, "")}`;
  await writeFile(path.join(await dataRoot(), folder, `${word}.txt`), "x");
  // Two neighbouring letters swapped.
  const typo = `${word.slice(0, 2)}${word[3]}${word[2]}${word.slice(4)}`;
  await expect(async () => {
    await page.goto(`/search?q=${encodeURIComponent(typo)}`);
    await expect(page.getByText("Similar names", { exact: true })).toBeVisible({
      timeout: 2_000,
    });
  }).toPass();
  const row = page
    .locator(`[data-entry-path="${folder}/${word}.txt"]`)
    .filter({ visible: true });
  await expect.poll(() => nameMarks(row)).toBe(word);
});

test("drops a trashed result loaded by Show more and updates the count", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `paged-${token}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  for (let i = 0; i < 230; i++)
    await writeFile(path.join(directory, `report-${token}-${i}.txt`), "x");
  const status = page.getByRole("status").filter({ hasText: "matches" });
  await expect(async () => {
    await page.goto(`/search?q=report-${token}`);
    // The count can read "or more" until every layer has answered.
    await expect(status).toHaveText(
      /^Showing 200 of 230( or more)? matches\.$/,
      {
        timeout: 2_000,
      },
    );
  }).toPass();
  await page.getByRole("button", { name: "Show 30 more", exact: true }).click();
  await expect(status).toHaveText("230 matches.");
  const rows = page
    .locator(`[data-entry-path^="${folder}/"]`)
    .filter({ visible: true });
  await rows.last().scrollIntoViewIfNeeded();
  const last = await rows.last().getAttribute("data-entry-path");
  if (!last) throw new Error("The last search result has no path.");
  await rpc.files.delete.mutate({ path: last });
  await expect(status).toHaveText("229 matches.");
  await expect(
    page.locator(`[data-entry-path="${last}"]`).filter({ visible: true }),
  ).toHaveCount(0);
});

test("a page that restarts replaces the results instead of piling onto them", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `restart-${token}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  for (let i = 0; i < 230; i++)
    await writeFile(path.join(directory, `memo-${token}-${i}.txt`), "x");
  const status = page.getByRole("status").filter({ hasText: "matches" });
  await expect(async () => {
    await page.goto(`/search?q=memo-${token}`);
    await expect(status).toHaveText("Showing 200 of 230 matches.", {
      timeout: 2_000,
    });
  }).toPass();
  // Starring changes the caller's history, so the next page cannot continue this one.
  await rpc.catalog.bookmark.mutate({
    path: `${folder}/memo-${token}-229.txt`,
    starred: true,
  });
  const more = page.getByRole("button", { name: "Show 30 more", exact: true });
  await more.click();
  await expect(status).toHaveText("230 matches.");
  await expect(
    page.getByRole("status").filter({ hasText: "rebuilt from the top" }),
  ).toBeVisible();
  const shown = await page
    .locator(`[data-entry-path^="${folder}/"]`)
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-entry-path")),
    );
  // Rows render in a window; every rendered one is distinct.
  expect(new Set(shown).size).toBe(shown.length);
  await expect(
    page.getByRole("button", { name: /^Show \d+ more$/ }),
  ).toHaveCount(0);
});

test("a search the server is pacing says to wait a moment, without alarm", async ({
  page,
}) => {
  // The batched answer tRPC sends when the per-person search limit refuses a search.
  const searches = (url: URL) =>
    url.pathname.startsWith("/api/trpc/catalog.search");
  await page.route(searches, (route) => {
    const url = new URL(route.request().url());
    const calls = url.pathname.slice("/api/trpc/".length).split(",").length;
    const error = {
      error: {
        message: "Too many searches.",
        code: -32029,
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      },
    };
    return route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify(
        url.searchParams.has("batch")
          ? Array.from({ length: calls }, () => error)
          : error,
      ),
    });
  });
  await page.goto(`/search?q=${randomUUID().slice(0, 8)}`);
  const notice = page
    .getByRole("status")
    .filter({ hasText: "still answering your earlier searches" });
  await expect(notice).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("No matching files")).toHaveCount(0);
  await page.unroute(searches);
  await page.getByRole("button", { name: "Search again", exact: true }).click();
  await expect(notice).toBeHidden();
  await expect(page.getByText("No matching files")).toBeVisible();
});

test("suggestions and focused results stay clear of the sticky header and toolbar", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  const folder = `layering-${token}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  for (let i = 0; i < 40; i++)
    await writeFile(
      path.join(await dataRoot(), folder, `stack-${token}-${i}.txt`),
      "x",
    );

  // Inside a folder the sticky toolbar sits right under the header, where suggestions open.
  await page.goto(`/browse/${folder}`);
  const box = page.getByRole("combobox", { name: "Search files" });
  const option = page
    .getByRole("listbox", { name: "Search suggestions" })
    .getByRole("option", { name: new RegExp(`stack-${token}-\\d+\\.txt`) })
    .first();
  await expect(async () => {
    await box.fill("");
    await box.fill(`stack-${token}`);
    await expect(option).toBeVisible({ timeout: 2_000 });
  }).toPass();
  expect(
    await option.evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return element.contains(
        document.elementFromPoint(left + width / 2, top + height / 2),
      );
    }),
  ).toBe(true);

  // Results have no toolbar: the header alone must not cover the row keyboard focus moves to.
  await box.press("Enter");
  const rows = page.locator(`[data-entry-name^="stack-${token}-"]`);
  await expect(rows.first()).toBeVisible();
  await rows.first().focus();
  for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
  for (let i = 0; i < 25; i++) await page.keyboard.press("ArrowUp");
  const focused = page.locator(`[data-entry-name^="stack-${token}-"]:focus`);
  await expect(focused).toHaveCount(1);
  const header = await page.locator("header").first().boundingBox();
  const row = await focused.boundingBox();
  expect(header).not.toBeNull();
  expect(row).not.toBeNull();
  expect(row?.y ?? 0).toBeGreaterThanOrEqual(
    (header?.y ?? 0) + (header?.height ?? 0),
  );
});

test("arrow keys reach Show all results, which Enter opens", async ({
  page,
  context,
}) => {
  const token = randomUUID().slice(0, 8);
  // The folder's own name must not match, so the two files are the only matches.
  const folder = `show-all-${randomUUID().slice(0, 8)}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  for (const name of ["first", "second"])
    await writeFile(
      path.join(await dataRoot(), folder, `${name}-${token}.txt`),
      "x",
    );
  await page.goto("/");
  const box = page.getByRole("combobox", { name: "Search files" });
  const suggestions = page.getByRole("listbox", { name: "Search suggestions" });
  const matches = suggestions.getByRole("option", {
    name: new RegExp(`-${token}\\.txt`),
  });
  await expect(async () => {
    await box.fill("");
    await box.fill(token);
    await expect(matches).toHaveCount(2, { timeout: 2_000 });
  }).toPass();
  const showAll = suggestions.getByRole("option", { name: /^Show all/ });
  const activeIsShowAll = async () =>
    (await box.getAttribute("aria-activedescendant")) ===
    (await showAll.getAttribute("id"));

  // Up from the text wraps to the last option, Show all.
  await box.press("ArrowUp");
  expect(await activeIsShowAll()).toBe(true);
  await expect(showAll).toHaveAttribute("aria-selected", "true");
  // Down from Show all returns to the text, then walks the matches to Show all.
  await box.press("ArrowDown");
  await expect(box).not.toHaveAttribute("aria-activedescendant");
  for (let i = 0; i < 2; i++) await box.press("ArrowDown");
  expect(await activeIsShowAll()).toBe(false);
  await box.press("ArrowDown");
  expect(await activeIsShowAll()).toBe(true);
  await box.press("Enter");
  await expect(page).toHaveURL(`/search?q=${token}`);
});

test("a results page opened from its address shows its search in the box", async ({
  page,
}) => {
  const token = randomUUID().slice(0, 8);
  await page.goto(`/search?q=${token}`);
  const box = page.getByRole("combobox", { name: "Search files" });
  await expect(box).toHaveValue(token);
  await box.fill(`${token}-other`);
  await box.press("Enter");
  await expect(page).toHaveURL(`/search?q=${token}-other`);
  await page.goBack();
  await expect(page).toHaveURL(`/search?q=${token}`);
  await expect(box).toHaveValue(token);
});

test("Enter searches and closes the suggestions", async ({ page, context }) => {
  const token = randomUUID().slice(0, 8);
  const folder = `enter-${token}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await page.goto("/");
  const box = page.getByRole("combobox", { name: "Search files" });
  const suggestions = page.getByRole("listbox", { name: "Search suggestions" });
  await box.fill(token);
  await expect(suggestions).toBeVisible();
  await box.press("Enter");
  await expect(page).toHaveURL(`/search?q=${token}`);
  await expect(suggestions).toBeHidden();
  await expect(box).toHaveAttribute("aria-expanded", "false");
  // Typing again brings them back.
  await box.press("End");
  await box.pressSequentially("x");
  await expect(suggestions).toBeVisible();
});
