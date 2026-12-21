import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { action, asMember, client, newestFirst, test, upload } from "./helpers";

const day = 24 * 60 * 60 * 1000;

async function openSharing(page: Page, name: string, isMobile: boolean) {
  await action(page, name, "Share", isMobile);
  const dialog = page.getByRole("dialog", {
    name: `Share ${name}`,
    exact: true,
  });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("a link's row edits it in place, keeping its address, and asks before turning it off", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `rows-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
    mode: "view",
  });
  // Its own items in the drive root, which other tests fill too, are listed first.
  await newestFirst(context);
  await page.goto("/");
  const dialog = await openSharing(page, folder, isMobile);
  const links = dialog.getByRole("list", { name: "Links", exact: true });
  await expect(links.getByRole("listitem")).toHaveCount(1);
  const row = links.getByRole("listitem").first();
  await expect(row).toContainText("View only");
  await expect(row).toContainText("No expiry");
  await expect(row).toContainText("0 opens");

  const options = dialog.getByRole("button", {
    name: "Options for View only link",
    exact: true,
  });
  await options.click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const editor = dialog.getByRole("form", { name: "Edit View only link" });
  await editor.getByRole("button", { name: "Download", exact: true }).click();
  await editor.getByRole("combobox", { name: "Expires" }).click();
  await page.getByRole("option", { name: "In 7 days", exact: true }).click();
  await editor.getByLabel("Open limit", { exact: true }).fill("5");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(row).toContainText("View and download");
  await expect(row).toContainText("7d left");
  await expect(row).toContainText("0/5 opens");
  // Focus goes back to the row's options, which reopened the row.
  await expect(
    dialog.getByRole("button", { name: "Options for View and download link" }),
  ).toBeFocused();
  const [saved] = (await rpc.shares.list.query()).flatMap((share) =>
    share.kind === "managed" && share.targets[0] === folder ? [share] : [],
  );
  expect(saved?.token).toBe(token);
  expect(saved?.mode).toBe("download");
  expect(saved?.maxDownloads).toBe(5);
  expect(saved?.expiresAt ?? 0).toBeGreaterThan(Date.now() + 6.9 * day);

  // Turning off asks in the row's place; Cancel keeps the link.
  const rowOptions = dialog.getByRole("button", {
    name: "Options for View and download link",
  });
  await rowOptions.click();
  await page.getByRole("menuitem", { name: "Turn off", exact: true }).click();
  await expect(dialog.getByText("Turn off this link?")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row).toContainText("View and download");
  await rowOptions.click();
  await page.getByRole("menuitem", { name: "Turn off", exact: true }).click();
  await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(dialog.getByText("No links yet.")).toBeVisible();
  expect(
    (await rpc.shares.list.query()).some(
      (share) => share.kind === "managed" && share.targets[0] === folder,
    ),
  ).toBe(false);
  await expect(
    dialog.getByRole("button", { name: "New link", exact: true }),
  ).toBeFocused();
});

test("a file offers view and download links, a folder upload links too, and changes hold off a press outside", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `kinds-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const types = (dialog: ReturnType<Page["getByRole"]>) =>
    dialog
      .getByRole("group", { name: "Link type" })
      .getByRole("button")
      .allInnerTexts();

  // A file of its own, in its own folder: the drive root other tests fill lists files last.
  await page.goto(`/browse/${folder}`);
  await upload(page, "alpha.txt", "Alpha");
  const file = await openSharing(page, "alpha.txt", isMobile);
  await file.getByRole("button", { name: "New link", exact: true }).click();
  expect((await types(file)).map((text) => text.trim())).toEqual([
    "View",
    "Download",
  ]);
  await file.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    file.getByRole("button", { name: "New link", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(file).toBeHidden();

  // Its own folder in the drive root, which other tests fill too, is listed first.
  await newestFirst(context);
  await page.goto("/");
  const dialog = await openSharing(page, folder, isMobile);
  await dialog.getByRole("button", { name: "New link", exact: true }).click();
  expect((await types(dialog)).map((text) => text.trim())).toEqual([
    "View",
    "Download",
    "Upload",
  ]);
  await dialog.getByRole("button", { name: "Upload", exact: true }).click();
  await dialog.getByLabel("Note for uploaders", { exact: true }).fill("Hi");
  // A press outside keeps the typed note.
  await page.mouse.click(2, 2);
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByLabel("Note for uploaders", { exact: true }),
  ).toHaveValue("Hi");
  await dialog.getByRole("button", { name: "Create and copy" }).click();
  const row = dialog
    .getByRole("list", { name: "Links", exact: true })
    .getByRole("listitem")
    .filter({ hasText: "Upload only" });
  await expect(row).toContainText("No expiry");
  const [request] = (await rpc.fileRequests.list.query()).filter(
    (entry) => entry.path === folder,
  );
  expect(request?.note).toBe("Hi");
  // With nothing pending, a press outside closes it.
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
});

test("someone with Admin on an item sees a link another account made to it, by whom, and can turn it off", async ({
  account,
  page,
  browser,
  context,
  isMobile,
}) => {
  const folder = `others-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
    mode: "view",
  });
  const { member, memberContext } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [{ path: folder, permission: "admin" }],
  );
  try {
    await member.goto("/shared");
    const dialog = await openSharing(member, folder, isMobile);
    const rows = dialog
      .getByRole("list", { name: "Links", exact: true })
      .getByRole("listitem");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(`By ${account.name}`);
    await dialog
      .getByRole("button", { name: "Options for View only link", exact: true })
      .click();
    await member
      .getByRole("menuitem", { name: "Turn off", exact: true })
      .click();
    await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(dialog.getByText("No links yet.")).toBeVisible();
    expect(
      (await rpc.shares.list.query()).some(
        (share) => share.kind === "managed" && share.token === token,
      ),
    ).toBe(false);
  } finally {
    await memberContext.close();
  }
});

/** A finger dragged straight down by `distance` from `y` (from the middle of `on` by default). */
async function dragDown(page: Page, on: Locator, distance: number, y?: number) {
  const box = await on.boundingBox();
  if (!box) throw new Error("Nothing to drag.");
  const cdp = await page.context().newCDPSession(page);
  const x = Math.round(box.x + box.width / 2);
  const from = Math.round(y ?? box.y + box.height / 2);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y: from }],
  });
  for (let step = 1; step <= 12; step++)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: Math.round(from + (distance * step) / 12) }],
    });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
}

test("on a phone the share sheet swipes down to close, scrolls without closing, and asks before a swipe discards changes", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(!isMobile, "The share dialog is a sheet in a narrow window.");
  const folder = `sheet-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  // Enough links that the sheet's body scrolls.
  for (let index = 0; index < 12; index++)
    await rpc.shares.create.mutate({ path: folder, expiresAt: null });
  // Its own folder in the drive root, which other tests fill too, is listed first.
  await newestFirst(context);
  await page.goto("/");

  let sheet = await openSharing(page, folder, isMobile);
  const body = sheet.getByRole("list", { name: "Links", exact: true });
  await body.getByRole("listitem").last().scrollIntoViewIfNeeded();
  const scroller = body.locator(
    "xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]",
  );
  const scrolled = await scroller.evaluate((element) => element.scrollTop);
  expect(scrolled).toBeGreaterThan(0);
  // A drag down inside the scrolled body scrolls it back, and the sheet stays.
  await dragDown(page, scroller, 120);
  await expect(sheet).toBeVisible();
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeLessThan(
    scrolled,
  );
  // From the handle, it closes.
  const handle = sheet.locator('[data-slot="drawer-swipe-handle"]');
  await dragDown(page, handle, 400);
  await expect(sheet).toBeHidden();

  sheet = await openSharing(page, folder, isMobile);
  await sheet.getByRole("button", { name: "New link", exact: true }).click();
  await sheet.getByRole("button", { name: "Upload", exact: true }).click();
  const note = sheet.getByLabel("Note for uploaders", { exact: true });
  await note.fill("Hi");
  await dragDown(page, sheet.locator('[data-slot="drawer-swipe-handle"]'), 400);
  const ask = page.getByRole("alertdialog", { name: "Discard your changes?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(ask).toBeHidden();
  await expect(note).toHaveValue("Hi");
  await dragDown(page, sheet.locator('[data-slot="drawer-swipe-handle"]'), 400);
  await ask.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(sheet).toBeHidden();
  expect(
    (await rpc.shares.list.query()).filter(
      (share) => share.kind === "managed" && share.targets[0] === folder,
    ),
  ).toHaveLength(12);
});
