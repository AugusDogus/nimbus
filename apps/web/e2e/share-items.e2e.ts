import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import { action, asMember, client, test } from "./helpers";
import { dataRoot } from "./pdf-files";

const mod = process.platform === "darwin" ? "Meta" : "Control";

const entry = (page: Page, name: string) =>
  page.locator(`[data-entry-name="${name}"]`);
const bar = (page: Page) =>
  page.getByRole("toolbar", { name: "Selected items" });

/** A folder of items to share, with a sibling sharing a prefix that must stay private. */
async function itemsFolder(prefix = "items") {
  const folder = `${prefix}-${randomUUID()}`;
  const root = path.join(await dataRoot(), folder);
  await mkdir(path.join(root, "album/inner"), { recursive: true });
  await mkdir(path.join(root, "albumx"));
  await writeFile(path.join(root, "album/cover.txt"), "Cover notes");
  await writeFile(path.join(root, "album/inner/deep.txt"), "Deep notes");
  await writeFile(path.join(root, "notes.txt"), "Notes body");
  await writeFile(path.join(root, "report.txt"), "Report body");
  await writeFile(path.join(root, "albumx/secret.txt"), "Private");
  return folder;
}

/** Select `names` in the folder shown: with the modifier key, or a long press then taps. */
async function select(page: Page, names: string[], mobile: boolean) {
  const [first, ...rest] = names;
  if (first === undefined) return;
  if (!mobile) {
    for (const name of names)
      await entry(page, name).click({ modifiers: [mod] });
    return;
  }
  const target = entry(page, first);
  await expect(target).toHaveAttribute("draggable", "false");
  const point = {
    clientX: 100,
    clientY: 100,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
  };
  await target.dispatchEvent("pointerdown", point);
  await page.waitForTimeout(600);
  await target.dispatchEvent("pointerup", point);
  await target.dispatchEvent("click", point);
  for (const name of rest) await entry(page, name).tap();
}

/**
 * Share the selection: from the bar, or on a phone, whose bar has no room for it, from the
 * selected items' menu.
 */
async function shareSelection(page: Page, count: number, mobile: boolean) {
  if (!mobile) {
    await bar(page).getByRole("button", { name: "Share", exact: true }).click();
    return;
  }
  await expect(
    bar(page).getByRole("button", { name: "Share", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: `Actions for ${count} selected items` })
    .first()
    .click();
  await page
    .getByRole("button", { name: `Share ${count} items…`, exact: true })
    .click();
}

const opens = async (page: Page, token: string) =>
  (await (await client(page.context())).shares.list.query()).flatMap((link) =>
    link.kind === "managed" && link.token === token ? [link.downloadCount] : [],
  )[0];

/** The items the page lists, not the steps of its breadcrumbs. */
const listed = (visitor: Page) =>
  visitor.getByRole("main").locator(":scope > ul > li");

async function crumb(visitor: Page, name: string): Promise<Locator> {
  const trail = visitor.getByRole("navigation", { name: "Breadcrumbs" });
  await expect(trail).toBeVisible();
  return trail.getByRole("button", { name, exact: true });
}

test.beforeEach(async ({ context }) => {
  await (
    await client(context)
  ).prefs.set.mutate({
    view: "list",
    sortField: "name",
    sortDirection: "asc",
    groupLists: true,
    listGrouping: {},
  });
});

test("one public link opens several selected items, lists them at its top and stays within them", async ({
  page,
  context,
  browser,
  isMobile,
}, testInfo) => {
  const folder = await itemsFolder();
  await page.goto(`/browse/${folder}`);
  await select(page, ["album", "notes.txt", "report.txt"], isMobile);
  await expect(bar(page)).toContainText("3");
  await bar(page).screenshot({
    path: testInfo.outputPath("share-items-bar.png"),
  });
  await shareSelection(page, 3, isMobile);
  const dialog = page.getByRole("dialog", { name: "Share 3 items" });
  await expect(dialog).toContainText("share each item on its own");
  await dialog.getByRole("button", { name: "View", exact: true }).click();
  await page.screenshot({
    path: testInfo.outputPath("share-items-dialog.png"),
  });
  await dialog
    .getByRole("button", { name: "Create and copy", exact: true })
    .click();
  await expect(dialog).toBeHidden();

  const rpc = await client(context);
  const [link] = (await rpc.shares.list.query()).flatMap((share) =>
    share.kind === "managed" && share.targets.includes(`${folder}/album`)
      ? [share]
      : [],
  );
  expect(link?.targets).toEqual([
    `${folder}/album`,
    `${folder}/notes.txt`,
    `${folder}/report.txt`,
  ]);
  if (!link) throw new Error("The dialog created no link to the items.");
  expect(link.mode).toBe("view");

  // Each item's sharing lists the link, by what else it opens.
  await page.goto(`/browse/${folder}`);
  await action(page, "notes.txt", "Share", isMobile);
  const sharing = page.getByRole("dialog", { name: "Share notes.txt" });
  await expect(
    sharing.getByRole("list", { name: "Links" }).getByRole("listitem"),
  ).toContainText("Link to this and 2 other items");
  await sharing.getByRole("button", { name: "Close", exact: true }).click();

  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize(),
    isMobile,
    hasTouch: isMobile,
  });
  try {
    const visitor = await anonymous.newPage();
    await visitor.goto(`/s/${link.token}`);
    await expect(
      visitor.getByRole("heading", { name: "Shared items" }),
    ).toBeVisible();
    await expect(visitor.getByText("3 items")).toBeVisible();
    await expect(listed(visitor)).toHaveText([
      "album",
      "notes.txt",
      "report.txt",
    ]);
    // View only: no download of any kind.
    await expect(visitor.getByRole("link", { name: /Download/ })).toHaveCount(
      0,
    );
    await visitor.screenshot({
      path: testInfo.outputPath("share-items.png"),
      fullPage: true,
    });

    await visitor.getByRole("button", { name: "album", exact: true }).click();
    await expect(listed(visitor)).toHaveText(["inner", "cover.txt"]);
    await visitor.getByRole("button", { name: "inner", exact: true }).click();
    await expect(listed(visitor)).toHaveText(["deep.txt"]);
    await (await crumb(visitor, "album")).waitFor();
    await visitor.screenshot({
      path: testInfo.outputPath("share-items-trail.png"),
    });
    await (await crumb(visitor, "album")).click();
    await expect(listed(visitor)).toHaveText(["inner", "cover.txt"]);
    await (await crumb(visitor, "Shared items")).click();
    await expect(listed(visitor)).toHaveCount(3);
    // Browsing between the items opens nothing, so it counts nothing.
    expect(await opens(page, link.token)).toBe(0);

    // The text is asked for once, also when React mounts its view twice in development.
    const asked: string[] = [];
    visitor.on("request", (sent) => {
      const url = new URL(sent.url());
      if (
        url.pathname === `/api/share/${link.token}` &&
        url.searchParams.get("path") === "notes.txt" &&
        url.searchParams.has("preview")
      )
        asked.push(sent.url());
    });
    await visitor
      .getByRole("button", { name: "notes.txt", exact: true })
      .click();
    await expect(visitor.locator("pre")).toHaveText("Notes body");
    await expect.poll(() => opens(page, link.token)).toBe(1);
    expect(asked).toHaveLength(1);
    await (await crumb(visitor, "Shared items")).click();
    await expect(listed(visitor)).toHaveCount(3);
    expect(await opens(page, link.token)).toBe(1);

    const request = (child: string, query = "preview=1") =>
      anonymous.request.get(
        `/api/share/${link.token}?path=${encodeURIComponent(child)}&${query}`,
      );
    for (const outside of [
      "albumx/secret.txt",
      "album/../albumx/secret.txt",
      "../albumx/secret.txt",
      "../../secret.txt",
      `${folder}/albumx/secret.txt`,
    ])
      expect((await request(outside)).status()).toBe(403);
    expect(
      (await request("album%2F..%2Falbumx%2Fsecret.txt")).status(),
    ).not.toBe(200);
    // A view-only link sends no ZIP.
    expect((await request("", "download=1")).status()).toBe(403);
  } finally {
    await anonymous.close();
  }

  // Turning the link off from one item's sharing removes it for all of them.
  await action(page, "report.txt", "Share", isMobile);
  const reportSharing = page.getByRole("dialog", { name: "Share report.txt" });
  await reportSharing
    .getByRole("button", { name: "Options for View only link" })
    .click();
  await page.getByRole("menuitem", { name: "Turn off", exact: true }).click();
  await expect(reportSharing).toContainText("for all 3 items");
  await reportSharing
    .getByRole("button", { name: "Turn off", exact: true })
    .click();
  await expect(reportSharing.getByText("No links yet.")).toBeVisible();
  expect(
    (await rpc.shares.list.query()).some((share) => share.id === link.id),
  ).toBe(false);
});

test("a link to several items downloads them all as one ZIP, follows a renamed item and ends with its last", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, "Downloads and access are the same on mobile.");
  const folder = await itemsFolder("all");
  const rpc = await client(context);
  const { token } = await rpc.shares.createForItems.mutate({
    paths: [`${folder}/album`, `${folder}/notes.txt`],
    expiresAt: null,
  });
  const zip = await page.request.get(`/api/share/${token}?path=&download=1`);
  expect(zip.status()).toBe(200);
  const archive = unzipSync(new Uint8Array(await zip.body()));
  expect(Object.keys(archive).sort()).toEqual([
    "album/",
    "album/cover.txt",
    "album/inner/",
    "album/inner/deep.txt",
    "notes.txt",
  ]);
  expect(strFromU8(archive["notes.txt"] ?? new Uint8Array())).toBe(
    "Notes body",
  );
  // A renamed item stays in the link under its new name, as with a link to one item.
  await rpc.files.rename.mutate({
    path: `${folder}/notes.txt`,
    newName: "renamed.txt",
  });
  const top = await page.request.get(`/api/share/${token}?path=`);
  const body: unknown = await top.json();
  expect(JSON.stringify(body)).toContain('"path":"renamed.txt"');
  expect(JSON.stringify(body)).not.toContain(folder);
  // Every item gone: the link shows that its items are missing.
  await rpc.files.delete.mutate({ path: `${folder}/album` });
  await rpc.files.delete.mutate({ path: `${folder}/renamed.txt` });
  const gone = await page.request.get(`/api/share/${token}?path=`);
  expect(gone.status()).toBe(404);
});

test("the share dialog names the selected items a member cannot share, and shares the rest", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, "The dialog is the same on mobile.");
  const folder = await itemsFolder("member");
  const { member, memberContext } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [
      { path: folder, permission: "read" },
      { path: `${folder}/album`, permission: "admin" },
      { path: `${folder}/report.txt`, permission: "admin" },
    ],
  );
  try {
    await (
      await client(memberContext)
    ).prefs.set.mutate({
      view: "list",
      sortField: "name",
      sortDirection: "asc",
      groupLists: true,
      listGrouping: {},
    });
    await member.goto(`/browse/${folder}`);
    await select(member, ["album", "notes.txt", "report.txt"], false);
    await shareSelection(member, 3, false);
    const dialog = member.getByRole("dialog", { name: "Share 3 items" });
    const left = dialog.getByRole("note", { name: "Items left out" });
    await expect(left).toContainText("notes.txt");
    await expect(left).toContainText("do not manage its sharing");
    await dialog
      .getByRole("button", { name: "Share 2 items", exact: true })
      .click();
    await expect(dialog).toBeHidden();
    const [created] = await (await client(memberContext)).shares.list.query();
    expect(created).toMatchObject({ kind: "managed" });
    expect(created?.kind === "managed" && created.targets).toEqual([
      `${folder}/album`,
      `${folder}/report.txt`,
    ]);
    // The server refuses an item the member cannot share, whatever the dialog sent.
    await expect(
      (await client(memberContext)).shares.createForItems.mutate({
        paths: [`${folder}/album`, `${folder}/notes.txt`],
        expiresAt: null,
      }),
    ).rejects.toThrow();
  } finally {
    await memberContext.close();
  }
});

test("someone who manages one item of a link sees no address or other names, and can only take that item out", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const folder = await itemsFolder("partial");
  const rpc = await client(context);
  const { token } = await rpc.shares.createForItems.mutate({
    paths: [`${folder}/album`, `${folder}/report.txt`],
    expiresAt: null,
  });
  const { member, memberContext } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [
      { path: folder, permission: "read" },
      { path: `${folder}/album`, permission: "admin" },
    ],
  );
  try {
    await member.goto(`/browse/${folder}`);
    await action(member, "album", "Share", isMobile);
    const dialog = member.getByRole("dialog", {
      name: "Share album",
      exact: true,
    });
    const row = dialog
      .getByRole("list", { name: "Links", exact: true })
      .getByRole("listitem")
      .first();
    await expect(row).toContainText("Link to this and 1 other item");
    await expect(dialog).not.toContainText("report.txt");
    // Only how many items, never the link's settings.
    await expect(row).toHaveText(
      "Link to this and 1 other itemYou do not manage all its items",
    );
    await expect(row.getByRole("button", { name: /^Copy/ })).toHaveCount(0);
    const forItem = await (
      await client(memberContext)
    ).shares.forItem.query({ path: `${folder}/album` });
    expect(JSON.stringify(forItem)).not.toContain(token);
    expect(JSON.stringify(forItem)).not.toContain("report.txt");

    await row.getByRole("button", { name: /^Options for/ }).click();
    await expect(
      member.getByRole("menuitem", { name: "Edit", exact: true }),
    ).toHaveCount(0);
    await expect(
      member.getByRole("menuitem", { name: "Turn off", exact: true }),
    ).toHaveCount(0);
    await member
      .getByRole("menuitem", {
        name: "Remove items you manage",
        exact: true,
      })
      .click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog.getByText("No links yet.")).toBeVisible();
    const [link] = (await rpc.shares.list.query()).flatMap((share) =>
      share.kind === "managed" && share.token === token ? [share] : [],
    );
    expect(link?.targets).toEqual([`${folder}/report.txt`]);
  } finally {
    await memberContext.close();
  }
});

test("items of a link that share a name are listed, opened and downloaded under names of their own", async ({
  page,
  context,
}) => {
  const folder = `twins-${randomUUID()}`;
  const root = path.join(await dataRoot(), folder);
  await mkdir(path.join(root, "one"), { recursive: true });
  await mkdir(path.join(root, "two"));
  await writeFile(path.join(root, "one/report.pdf"), "First report");
  await writeFile(path.join(root, "two/report.pdf"), "Second report");
  const { token } = await (
    await client(context)
  ).shares.createForItems.mutate({
    paths: [`${folder}/one/report.pdf`, `${folder}/two/report.pdf`],
    expiresAt: null,
  });
  const top: unknown = await (
    await page.request.get(`/api/share/${token}?path=`)
  ).json();
  expect(JSON.stringify(top)).toContain('"path":"report.pdf"');
  expect(JSON.stringify(top)).toContain('"path":"report (2).pdf"');
  await page.goto(`/s/${token}`);
  await expect(listed(page)).toHaveCount(2);
  for (const name of ["report.pdf", "report (2).pdf"])
    await expect(
      listed(page).getByRole("button", { name, exact: true }),
    ).toBeVisible();
  const second = await page.request.get(
    `/api/share/${token}?path=${encodeURIComponent("report (2).pdf")}&preview=1`,
  );
  expect(await second.text()).toBe("Second report");
  const zip = unzipSync(
    new Uint8Array(
      await (await page.request.get(`/api/share/${token}?download=1`)).body(),
    ),
  );
  expect(
    Object.fromEntries(
      Object.entries(zip).map(([name, bytes]) => [name, strFromU8(bytes)]),
    ),
  ).toEqual({
    "report.pdf": "First report",
    "report (2).pdf": "Second report",
  });
});
