import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { asMember, client, port, test } from "./helpers";

// Lists show their items in groups unless the account turns that off in Settings, or a list
// chooses for itself from its Sort menu. Without groups a computer shows columns, with each
// item's folder, and a phone one line per item, naming the folder only where a name repeats.

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("dataRoot" in manifest) ||
    typeof manifest.dataRoot !== "string"
  )
    throw new Error("The e2e server wrote no data root.");
  return manifest.dataRoot;
}

/**
 * A new account of its own, so no other test changes its preferences, with two folders in its
 * home, each holding a `notes.md`, and a budget in one: all opened, so Recent lists them, and
 * starred. Its page is signed in; close its context when done.
 */
async function opened(
  browser: Browser,
  context: BrowserContext,
  admin: Page,
  isMobile: boolean,
) {
  const { member, memberContext, home } = await asMember(
    browser,
    context,
    admin,
    isMobile,
    [],
  );
  const rpc = await client(memberContext);
  const tag = `group${randomUUID().slice(0, 8)}`;
  const root = await dataRoot();
  for (const folder of ["Design", "Photos"]) {
    await rpc.files.createFolder.mutate({
      path: home,
      name: `${tag}-${folder}`,
    });
    await writeFile(
      path.join(root, home, `${tag}-${folder}`, "notes.md"),
      folder,
    );
  }
  await writeFile(
    path.join(root, home, `${tag}-Design`, `${tag}.xlsx`),
    "sums",
  );
  for (const item of [
    `${tag}-Design/notes.md`,
    `${tag}-Photos/notes.md`,
    `${tag}-Design/${tag}.xlsx`,
  ]) {
    await rpc.catalog.bookmark.mutate({ path: `${home}/${item}` });
    await rpc.catalog.bookmark.mutate({
      path: `${home}/${item}`,
      starred: true,
    });
  }
  await rpc.prefs.set.mutate({
    ...(await rpc.prefs.get.query()),
    view: "list",
  });
  return {
    page: member,
    rpc,
    tag,
    home,
    budget: `${tag}.xlsx`,
    close: () => memberContext.close(),
  };
}

const titles = (page: Page) =>
  page.locator('[data-shape="section-title"]').filter({ visible: true });

const row = (page: Page, name: string) =>
  page.locator(`[data-entry-name="${name}"]`).filter({ visible: true });

/** Opens the list's Sort menu, or on a phone its sort and filter drawer. */
async function openSort(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page
      .getByRole("button", { name: "Sort and filter options", exact: true })
      .click();
    return page
      .getByRole("dialog", { name: "Sort & filter", exact: true })
      .getByRole("group", { name: "Group by" });
  }
  await page.getByRole("button", { name: "Sort files", exact: true }).click();
  return page.getByRole("menu");
}

/** Chooses one of the list's grouping choices; a phone's drawer stays open, so it is closed. */
async function groupBy(page: Page, isMobile: boolean, label: string) {
  const choices = await openSort(page, isMobile);
  await choices
    .getByRole(isMobile ? "button" : "menuitemcheckbox", {
      name: label,
      exact: true,
    })
    .click();
  if (isMobile) await page.keyboard.press("Escape");
}

test("lists are grouped by default: Recent by day, Starred by folder, a folder by type", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, tag, home, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    await page.goto("/recent");
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page).first()).toHaveText("Today");
    await page.goto("/starred");
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page)).toContainText([
      `${tag}-Design`,
      `${tag}-Photos`,
    ]);
    // A folder of files only has nothing to tell apart: one group, untitled. Both types are
    // titled.
    await page.goto(`/browse/${home}/${tag}-Design`);
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page)).toHaveCount(0);
    await writeFile(path.join(await dataRoot(), home, `${tag}.txt`), "loose");
    await page.goto(`/browse/${home}`);
    await expect(row(page, `${tag}.txt`)).toBeVisible();
    await expect(titles(page)).toHaveText(["Folders", "Files"]);
  } finally {
    await close();
  }
});

test("a list's own grouping from its Sort menu, and the reset back to the default", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, rpc, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    await page.goto("/recent");
    await expect(titles(page).first()).toHaveText("Today");
    await groupBy(page, isMobile, "None");
    await expect(titles(page)).toHaveCount(0);
    await expect
      .poll(async () => (await rpc.prefs.get.query()).listGrouping)
      .toEqual({ recent: "none" });
    // Other lists keep the default.
    await page.goto("/starred");
    await expect(titles(page).first()).toBeVisible();
    // The list's own choice survives a reload, and its menu offers a reset while it has one.
    await page.goto("/recent");
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page)).toHaveCount(0);
    const choices = await openSort(page, isMobile);
    await expect(
      choices.getByRole(isMobile ? "button" : "menuitemcheckbox", {
        name: "Default (Day)",
      }),
    ).toBeVisible();
    // On a computer Recent's whole menu shows, its last grouping choice included, unscrolled.
    if (!isMobile)
      await expect(
        choices.getByRole("menuitemcheckbox", { name: "None", exact: true }),
      ).toBeInViewport({ ratio: 1 });
    await page
      .getByRole("button", { name: "Reset grouping to default", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Reset grouping to default" }),
    ).toHaveCount(0);
    await expect
      .poll(async () => (await rpc.prefs.get.query()).listGrouping)
      .toEqual({});
    await page.keyboard.press("Escape");
    await expect(titles(page).first()).toHaveText("Today");
  } finally {
    await close();
  }
});

test("Settings turns grouping off for every list still on its default, and names those with their own", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, rpc, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    await rpc.prefs.set.mutate({
      ...(await rpc.prefs.get.query()),
      listGrouping: { starred: "group" },
    });
    await page.goto("/settings/appearance");
    const lists = page.getByRole("region", { name: "Lists" });
    await expect(
      lists.getByText("Starred uses its own setting."),
    ).toBeVisible();
    const toggle = lists.getByRole("switch", { name: "Group lists" });
    await expect(toggle).toBeChecked();
    await expect(
      lists.getByRole("button", { name: "Reset Group lists to default" }),
    ).toHaveCount(0);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect
      .poll(async () => (await rpc.prefs.get.query()).groupLists)
      .toBe(false);
    await page.goto("/recent");
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page)).toHaveCount(0);
    // Starred chose grouping for itself.
    await page.goto("/starred");
    await expect(titles(page).first()).toBeVisible();
    await page.goto("/settings/appearance");
    await lists
      .getByRole("button", { name: "Reset Group lists to default" })
      .click();
    await expect(toggle).toBeChecked();
    await expect
      .poll(async () => (await rpc.prefs.get.query()).groupLists)
      .toBe(true);
  } finally {
    await close();
  }
});

test("without groups, items say where they are: a Location column on a computer, and on a phone the folder of names that repeat", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, rpc, tag, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    await rpc.prefs.set.mutate({
      ...(await rpc.prefs.get.query()),
      listGrouping: { recent: "none" },
    });
    await page.goto("/recent");
    const notes = row(page, "notes.md").filter({ hasText: `${tag}-Photos` });
    await expect(notes).toBeVisible();
    await expect(
      row(page, "notes.md").filter({ hasText: `${tag}-Design` }),
    ).toBeVisible();
    // A row is named by its item alone; what the row shows beside the name describes it.
    await expect(row(page, budget)).toHaveAccessibleName(budget);
    await expect(row(page, budget)).toHaveAccessibleDescription(
      isMobile ? "Just now" : new RegExp(`${tag}-Design`),
    );
    if (isMobile) {
      // Its name is its own: no folder, and when it was opened at the right. Read as shown: the
      // computer's columns are in the row too, hidden.
      await expect(row(page, budget)).not.toContainText(`${tag}-Design`, {
        useInnerText: true,
      });
      await expect(notes).toContainText(`${tag}-Photos`, {
        useInnerText: true,
      });
      await expect(notes).toContainText("Just now", { useInnerText: true });
      await expect(page.locator('[data-shape="columns"]')).toBeHidden();
    } else {
      const columns = page.locator('[data-shape="columns"]');
      await expect(columns).toBeVisible();
      await expect(row(page, budget)).toContainText(`${tag}-Design`);
      // The column sorts by location, and again the other way round.
      await columns.getByRole("button", { name: "Location" }).click();
      await expect(page).toHaveURL(/sort=location-asc/);
      await columns.getByRole("button", { name: /^Location/ }).click();
      await expect(page).toHaveURL(/sort=location-desc/);
    }
  } finally {
    await close();
  }
});

test("grouped lists on a computer show the columns ungrouped ones do, under one sortable header", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, tag, home, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    await page.goto("/starred");
    await expect(row(page, budget)).toBeVisible();
    await expect(titles(page).first()).toBeVisible();
    const columns = page.locator('[data-shape="columns"]');
    if (isMobile) {
      // A phone's grouped rows are as they were: the name alone.
      await expect(columns).toBeHidden();
      await expect(row(page, budget)).toHaveText(budget, {
        useInnerText: true,
      });
      return;
    }
    await expect(columns).toBeVisible();
    // The column the list is sorted by says so after its title.
    for (const title of ["Name", "Location", "Modified", "Size"])
      await expect(
        columns.getByRole("button", { name: new RegExp(`^${title}`) }),
      ).toBeVisible();
    await expect(row(page, budget)).toContainText(`${tag}-Design`);
    await expect(row(page, budget)).toContainText("4 B");
    // The header sorts the groups' items, and the groups stay.
    await columns.getByRole("button", { name: "Size", exact: true }).click();
    await expect(page).toHaveURL(/sort=size-desc/);
    await expect(titles(page).first()).toBeVisible();
    // Recent's when is when each item was opened; a folder by type shows when it changed.
    await page.goto("/recent");
    await expect(
      columns.getByRole("button", { name: /^Opened/ }),
    ).toBeVisible();
    await expect(titles(page).first()).toHaveText("Today");
    await page.goto(`/browse/${home}`);
    await expect(row(page, `${tag}-Design`)).toBeVisible();
    await expect(
      columns.getByRole("button", { name: /^Modified/ }),
    ).toBeVisible();
    await expect(
      columns.getByRole("button", { name: "Location", exact: true }),
    ).toHaveCount(0);
  } finally {
    await close();
  }
});

test("in groups too, items whose names repeat say which folder each is in", async ({
  page: admin,
  browser,
  context,
  isMobile,
}) => {
  const { page, tag, budget, close } = await opened(
    browser,
    context,
    admin,
    isMobile,
  );
  try {
    // Both notes.md are under Today; the folder after each name tells them apart.
    await page.goto("/recent");
    await expect(titles(page).first()).toHaveText("Today");
    for (const folder of ["Design", "Photos"])
      await expect(
        row(page, "notes.md").filter({ hasText: `${tag}-${folder}` }),
      ).toContainText(`${tag}-${folder}`, { useInnerText: true });
    // A name of its own needs no folder on a phone, where its group says when; a computer's
    // Location column names every item's.
    if (isMobile) {
      await expect(row(page, budget)).toHaveText(budget, {
        useInnerText: true,
      });
      await expect(row(page, "notes.md").first()).not.toContainText(
        "Just now",
        { useInnerText: true },
      );
    } else
      await expect(row(page, budget)).toContainText(`${tag}-Design`, {
        useInnerText: true,
      });
  } finally {
    await close();
  }
});
