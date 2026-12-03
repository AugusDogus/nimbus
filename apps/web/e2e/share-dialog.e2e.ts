import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { action, asMember, client, test } from "./helpers";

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
  const [saved] = (await rpc.shares.list.query()).filter(
    (share) => share.path === folder,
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
    (await rpc.shares.list.query()).some((share) => share.path === folder),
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
  await page.goto("/");
  const types = (dialog: ReturnType<Page["getByRole"]>) =>
    dialog
      .getByRole("group", { name: "Link type" })
      .getByRole("button")
      .allInnerTexts();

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
    await expect(rows.first()).toContainText("By Nimbus Administrator");
    await dialog
      .getByRole("button", { name: "Options for View only link", exact: true })
      .click();
    await member
      .getByRole("menuitem", { name: "Turn off", exact: true })
      .click();
    await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(dialog.getByText("No links yet.")).toBeVisible();
    expect(
      (await rpc.shares.list.query()).some((share) => share.token === token),
    ).toBe(false);
  } finally {
    await memberContext.close();
  }
});
