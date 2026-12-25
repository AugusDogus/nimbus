import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import sharp from "sharp";
import { z } from "zod";
import { action, asMember, client, port, test } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

/** Open a file's preview from its folder, then its details: the panel, or on a phone the sheet. */
async function openDetails(page: Page, name: string, mobile: boolean) {
  await page
    .locator(`[data-entry-name="${name}"]`)
    .filter({ visible: true })
    .click();
  const preview = page.getByRole("dialog", { name, exact: true });
  await expect(preview).toBeVisible();
  const details = preview.getByRole("complementary", { name: "File details" });
  if (mobile) {
    if (
      (await preview.getByRole("button", { name: "Fewer details" }).count()) ===
      0
    )
      await preview.getByRole("button", { name: "More details" }).click();
  } else if (
    (await preview
      .getByRole("button", { name: "Details panel" })
      .getAttribute("aria-pressed")) !== "true"
  )
    await page.keyboard.press("i");
  await expect(details.getByRole("button", { name: "Activity" })).toBeVisible();
  return { preview, details };
}

const section = (details: ReturnType<Page["locator"]>, title: string) =>
  details.getByRole("button", { name: title, exact: false }).first();

test("sharing and activity appear while the media probe is still pending", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `probe-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await sharp({
    create: { width: 640, height: 480, channels: 3, background: "#4477aa" },
  })
    .png()
    .toFile(path.join(await dataRoot(), folder, "lake.png"));
  await page.addInitScript(() =>
    localStorage.setItem("nimbus.preview.details", "1"),
  );
  const release = Promise.withResolvers<void>();
  const probe = /\/api\/trpc\/[^?]*details\.media/;
  await page.route(probe, async (route) => {
    await release.promise;
    await route.continue();
  });
  await page.goto(`/browse/${folder}`);
  const probing = page.waitForRequest(probe);
  try {
    const { details } = await openDetails(page, "lake.png", isMobile);
    const request = await probing;
    expect(new URL(request.url()).pathname).not.toMatch(
      /details\.(info|sharing|activity)/,
    );
    await expect(details.getByText("Not shared")).toBeVisible();
    await expect(details.getByText("No activity recorded")).toBeVisible();
  } finally {
    release.resolve();
  }
  await expect(
    page.getByText(/640 × 480/).filter({ visible: true }),
  ).toBeVisible();
});

test("hover warms only the remembered sidebar and opening reuses it", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, "The mobile sheet starts closed");
  const folder = `warm-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "notes.txt"), "notes");
  await page.addInitScript(() =>
    localStorage.setItem("nimbus.preview.details", "1"),
  );
  await page.goto(`/browse/${folder}`);
  const requested: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    requested.push(...(pathname.match(/details\.\w+/g) ?? []));
  });
  const row = page.locator('[data-entry-name="notes.txt"]:visible');
  const warmed = page.waitForResponse(/\/api\/trpc\/[^?]*details\.activity/);
  await row.hover();
  await warmed;
  const sidebar = ["details.activity", "details.info", "details.sharing"];
  expect(requested.toSorted()).toEqual(sidebar);
  const { details } = await openDetails(page, "notes.txt", isMobile);
  await expect(details.getByText("No activity recorded")).toBeVisible();
  await expect(details.getByText("Not shared")).toBeVisible();
  expect(requested.filter((name) => sidebar.includes(name)).sort()).toEqual(
    sidebar,
  );
});

test("shows a photo's details in sections that remember being collapsed, and its place only when asked", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `details-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await sharp({
    create: { width: 640, height: 480, channels: 3, background: "#4477aa" },
  })
    .withExif({
      IFD0: { Make: "Canon", Model: "Canon EOS R5" },
      IFD2: {
        DateTimeOriginal: "2026:07:30 19:42:05",
        ExposureTime: "1/250",
        FNumber: "8/1",
        ISOSpeedRatings: "100",
      },
      IFD3: {
        GPSLatitudeRef: "N",
        GPSLatitude: "46/1 30/1 0/1",
        GPSLongitudeRef: "E",
        GPSLongitude: "7/1 57/1 3600/100",
      },
    })
    .jpeg()
    .toFile(path.join(directory, "a-lake.jpg"));
  await writeFile(path.join(directory, "b-notes.txt"), "one\r\ntwo\r\n");
  const placeRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("details.place"))
      placeRequests.push(request.url());
  });
  await page.goto(`/browse/${folder}`);
  let { preview, details } = await openDetails(page, "a-lake.jpg", isMobile);
  await expect(details.getByText("Canon EOS R5")).toBeVisible();
  await expect(details.getByText("1/250 s · f/8 · ISO 100")).toBeVisible();
  await expect(details.getByText("Hidden", { exact: true })).toBeVisible();
  // Nothing about where it was taken has left the server.
  expect(placeRequests).toEqual([]);
  await details
    .getByRole("button", { name: "Show where this photo was taken" })
    .click();
  await expect(details.getByText("46.5000° N, 7.9600° E")).toBeVisible();
  expect(placeRequests).toHaveLength(1);

  // The next file and back: the place is hidden again, and asked for again only on a press.
  // On a phone the open sheet covers the media and its bar; it folds first.
  if (isMobile)
    await preview.getByRole("button", { name: "Fewer details" }).click();
  await preview.getByRole("button", { name: "Next file" }).click();
  preview = page.getByRole("dialog", { name: "b-notes.txt", exact: true });
  details = preview.getByRole("complementary", { name: "File details" });
  if (isMobile)
    await preview.getByRole("button", { name: "More details" }).click();
  // A text file's encoding and line endings, read from what the preview loaded.
  await expect(details.getByText("CRLF", { exact: true })).toBeVisible();
  if (isMobile)
    await preview.getByRole("button", { name: "Fewer details" }).click();
  await preview.getByRole("button", { name: "Previous file" }).click();
  preview = page.getByRole("dialog", { name: "a-lake.jpg", exact: true });
  details = preview.getByRole("complementary", { name: "File details" });
  if (isMobile)
    await preview.getByRole("button", { name: "More details" }).click();
  await expect(details.getByText("Hidden", { exact: true })).toBeVisible();
  expect(placeRequests).toHaveLength(1);

  // Collapsed sections stay collapsed, with a one-line summary, the next time.
  const sharing = section(details, "Sharing");
  await sharing.click();
  await expect(sharing).toHaveAttribute("aria-expanded", "false");
  await expect(sharing).toContainText("Not shared");
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await page.reload();
  ({ details } = await openDetails(page, "a-lake.jpg", isMobile));
  await expect(section(details, "Sharing")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(section(details, "Details")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await section(details, "Sharing").click();
  if (!isMobile) {
    // The panel's open state is remembered too.
    await page.keyboard.press("Escape");
    await page
      .locator('[data-entry-name="a-lake.jpg"]')
      .filter({ visible: true })
      .click();
    await expect(
      page
        .getByRole("dialog", { name: "a-lake.jpg", exact: true })
        .getByRole("button", { name: "Details panel" }),
    ).toHaveAttribute("aria-pressed", "true");
  }
});

test("a file's activity follows it through a rename and a move", async ({
  page,
  context,
  isMobile,
}) => {
  const rpc = await client(context);
  const from = `inbox-${randomUUID()}`;
  const to = `album-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: from });
  await rpc.files.createFolder.mutate({ name: to });
  await writeFile(path.join(await dataRoot(), from, "draft.txt"), "words");
  await rpc.files.rename.mutate({
    path: `${from}/draft.txt`,
    newName: "final.txt",
  });
  await rpc.files.move.mutate({
    sourcePath: `${from}/final.txt`,
    destinationPath: to,
  });
  await page.goto(`/browse/${to}`);
  const { details } = await openDetails(page, "final.txt", isMobile);
  const activity = details.getByRole("region", { name: "Activity" });
  await expect(
    activity.getByText(`You moved it from ${from} to ${to}`),
  ).toBeVisible();
  await expect(
    activity.getByText("You renamed it from draft.txt"),
  ).toBeVisible();
});

test("someone who cannot manage sharing sees their own access, not who else has it or the links", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const rpc = await client(context);
  const folder = `team-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "plan.txt"), "plan");
  await rpc.shares.create.mutate({
    path: `${folder}/plan.txt`,
    expiresAt: null,
    mode: "view",
  });
  const { member, memberContext } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [{ path: folder, permission: "read" }],
  );
  try {
    await member.goto(`/browse/${folder}`);
    const { details } = await openDetails(member, "plan.txt", isMobile);
    const sharing = details.getByRole("region", { name: "Sharing" });
    await expect(sharing.getByText("Can view")).toBeVisible();
    await expect(sharing.getByText(/link/i)).toHaveCount(0);
    await expect(
      details.getByRole("button", { name: "Manage sharing" }),
    ).toHaveCount(0);
    // Their history says sharing changed, not how.
    await expect(
      details
        .getByRole("region", { name: "Activity" })
        .getByText("changed its sharing"),
    ).toBeVisible();
  } finally {
    await memberContext.close();
  }

  // The owner, who made the link, sees it with a copy button.
  await page.goto(`/browse/${folder}`);
  const { details } = await openDetails(page, "plan.txt", isMobile);
  const sharing = details.getByRole("region", { name: "Sharing" });
  await expect(sharing.getByText("View-only link")).toBeVisible();
  await expect(
    sharing.getByRole("button", { name: "Copy view-only link" }),
  ).toBeVisible();
  await expect(
    details
      .getByRole("region", { name: "Activity" })
      .getByText("You created a view-only link"),
  ).toBeVisible();
});

test("a file without an extension is named by the kind its bytes show, text once read as text", async ({
  page,
  context,
  isMobile,
}) => {
  const rpc = await client(context);
  const folder = `sniffed-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await writeFile(
    path.join(await dataRoot(), folder, "README"),
    "Plain words.\n",
  );
  await page.goto(`/browse/${folder}`);
  const { preview } = await openDetails(page, "README", isMobile);
  await expect(preview.getByText("Plain words.")).toBeVisible();
  await expect(
    preview.getByText("Text · 13 B", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await expect(preview.getByText("File · 13 B", { exact: true })).toHaveCount(
    0,
  );
});

test("restoring a version from the details shows the restored content's SHA-256", async ({
  account,
  page,
  context,
  request,
  isMobile,
}) => {
  const rpc = await client(context);
  const folder = `hash-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  const { token } = await rpc.appPasswords.create.mutate({
    name: `Hash ${randomUUID()}`,
  });
  const headers = {
    Authorization: `Basic ${Buffer.from(`${account.email}:${token}`).toString("base64")}`,
  };
  const sha256 = (data: string) =>
    createHash("sha256").update(data).digest("hex");
  for (const [data, status] of [
    ["first", 201],
    ["second", 204],
  ] as const)
    expect(
      (
        await request.put(`/dav/${folder}/backup.zip`, { headers, data })
      ).status(),
    ).toBe(status);
  await page.goto(`/browse/${folder}`);
  const { details } = await openDetails(page, "backup.zip", isMobile);
  await expect(details.getByTitle(sha256("second"))).toBeVisible();
  await details.getByRole("button", { name: "1 earlier" }).click();
  const versions = page.getByRole("dialog", {
    name: "Versions of backup.zip",
  });
  await versions.getByRole("button", { name: "Restore", exact: true }).click();
  await versions
    .getByRole("button", { name: "Confirm restore", exact: true })
    .click();
  await expect(versions.getByRole("listitem")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(versions).toBeHidden();
  await expect(details.getByTitle(sha256("first"))).toBeVisible();
});

test("a link turned off from the file's menu is gone from its details when previewed again", async ({
  page,
  context,
  isMobile,
}) => {
  const rpc = await client(context);
  const folder = `revoked-${randomUUID()}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await writeFile(path.join(await dataRoot(), folder, "plan.txt"), "plan");
  await rpc.shares.create.mutate({
    path: `${folder}/plan.txt`,
    expiresAt: null,
    mode: "view",
  });
  await page.goto(`/browse/${folder}`);
  const { preview, details } = await openDetails(page, "plan.txt", isMobile);
  const sharing = details.getByRole("region", { name: "Sharing" });
  await expect(sharing.getByText("View-only link")).toBeVisible();
  // On a phone the open sheet covers the preview's bar; it folds first.
  if (isMobile)
    await preview.getByRole("button", { name: "Fewer details" }).click();
  await preview.getByRole("button", { name: "Close", exact: true }).click();
  await expect(preview).toBeHidden();

  await action(page, "plan.txt", "Share", isMobile);
  const dialog = page.getByRole("dialog", {
    name: "Share plan.txt",
    exact: true,
  });
  await dialog
    .getByRole("button", { name: "Options for View only link", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Turn off", exact: true }).click();
  await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(dialog.getByText("No links yet.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await openDetails(page, "plan.txt", isMobile);
  await expect(sharing.getByText("Not shared")).toBeVisible();
  await expect(sharing.getByText("View-only link")).toHaveCount(0);
});
