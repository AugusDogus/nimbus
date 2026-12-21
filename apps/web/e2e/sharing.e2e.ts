import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { newestFirst, test } from "./helpers";
import { dataRoot } from "./pdf-files";
import {
  action,
  client,
  createFolder,
  downloadText,
  login,
  origin,
  password,
  upload,
} from "./helpers";

test("public folder links require passwords, confine downloads and honor revocation and expiry", async ({
  page,
  context,
  browser,
  isMobile,
}, testInfo) => {
  const folder = `shared-${randomUUID()}`;
  const body = "A file shared with someone outside Nimbus.";
  const rpc = await client(context);
  // Its own items in the drive root, which other tests fill too, are listed first.
  await newestFirst(context);
  await page.goto("/");
  await createFolder(page, folder, isMobile);
  await page.getByRole("link", { name: folder, exact: true }).click();
  await expect(page).toHaveURL(`/browse/${folder}`);
  await expect(
    page.getByRole("heading", { name: "This folder is empty" }),
  ).toBeVisible();
  await upload(page, "shared-note.txt", body);
  await page.goto("/");
  await action(page, folder, "Share", isMobile);
  const sharing = page.getByRole("dialog", {
    name: `Share ${folder}`,
    exact: true,
  });
  await sharing.getByRole("button", { name: "New link", exact: true }).click();
  await sharing.getByRole("switch", { name: "Password", exact: true }).click();
  await sharing
    .getByLabel("New password", { exact: true })
    .fill("share-password-42");
  await sharing
    .getByRole("button", { name: "Create and copy", exact: true })
    .click();
  const row = sharing
    .getByRole("list", { name: "Links", exact: true })
    .getByRole("listitem")
    .filter({ hasText: "View and download" });
  await expect(row).toContainText("Password");
  await expect(row).toContainText("No expiry");
  await expect(
    row.getByRole("button", {
      name: "Copy View and download link",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    sharing.getByRole("heading", { name: `Share ${folder}`, exact: true }),
  ).toBeInViewport();
  await expect(
    sharing.getByRole("button", { name: "Close", exact: true }),
  ).toBeInViewport();
  const [token] = (await rpc.shares.list.query()).flatMap((share) =>
    share.kind === "managed" && share.targets[0] === folder
      ? [share.token]
      : [],
  );
  if (!token) throw new Error("The share UI created no link to the folder.");
  const publicURL = `${origin}/s/${token}`;
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    document
      .querySelectorAll('[role="dialog"]')
      .forEach((dialog) => dialog.scrollTo(0, 0));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.screenshot({
    path: testInfo.outputPath("sharing.png"),
    fullPage: true,
  });
  const anonymous = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize(),
  });
  try {
    const visitor = await anonymous.newPage();
    expect(
      (await anonymous.request.get(`/api/share/${token}?download=1`)).status(),
    ).toBe(401);
    await visitor.goto(publicURL);
    await expect(
      visitor.getByRole("heading", { name: "Protected share" }),
    ).toBeVisible();
    await visitor
      .getByLabel("Password", { exact: true })
      .fill("incorrect-password");
    await visitor.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(
      visitor.getByRole("alert").filter({ hasText: "incorrect" }),
    ).toBeVisible();
    await visitor
      .getByLabel("Password", { exact: true })
      .fill("share-password-42");
    await visitor.getByRole("button", { name: "Unlock", exact: true }).click();
    await visitor
      .getByRole("button", { name: "shared-note.txt", exact: true })
      .click();
    await expect(visitor.locator("pre")).toHaveText(body);
    const download = visitor.waitForEvent("download");
    await visitor.getByRole("link", { name: "Download", exact: true }).click();
    expect(await downloadText(await download)).toBe(body);
    const escaped = await anonymous.request.get(
      `/api/share/${token}?path=${encodeURIComponent("../alpha.txt")}&download=1`,
    );
    expect(escaped.status()).toBe(403);
    await visitor
      .getByRole("navigation", { name: "Breadcrumbs" })
      .getByRole("button", { name: folder, exact: true })
      .click();
    const zip = await anonymous.request.get(`/api/share/${token}?download=1`);
    expect(zip.status()).toBe(200);
    expect((await zip.body()).subarray(0, 2).toString()).toBe("PK");
    await visitor.screenshot({
      path: testInfo.outputPath("public-share.png"),
      fullPage: true,
    });
    await page.goto("/shared");
    await expect(
      page.getByRole("heading", { name: "Shared", exact: true }),
    ).toBeVisible();
    const received = page.getByRole("tab", {
      name: "Shared with me",
      exact: true,
    });
    const publicLinks = page.getByRole("tab", {
      name: "Public links",
      exact: true,
    });
    await expect(received).toHaveAttribute("aria-selected", "true");
    await received.focus();
    await received.press("ArrowRight");
    await expect(publicLinks).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL("/shared?tab=links");
    await page.reload();
    await expect(publicLinks).toHaveAttribute("aria-selected", "true");
    await received.click();
    await expect(page).toHaveURL("/shared");
    await page.goto("/shares");
    await expect(page).toHaveURL("/shared?tab=links");
    await expect(publicLinks).toHaveAttribute("aria-selected", "true");
    const record = page.getByRole("listitem").filter({
      has: page.getByRole("link", { name: `Files / ${folder}`, exact: true }),
    });
    // Each button names the item its link is to.
    await expect(
      record.getByRole("button", {
        name: `Copy link to ${folder}`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      record.getByRole("button", {
        name: `Edit link to ${folder}`,
        exact: true,
      }),
    ).toBeVisible();
    await record
      .getByRole("button", { name: `Revoke link to ${folder}`, exact: true })
      .click();
    const confirm = page.getByRole("alertdialog", {
      name: "Revoke this link?",
    });
    await confirm.getByRole("button", { name: "Revoke link" }).click();
    // The open dialog hides the list from the accessibility tree, so wait for it to close,
    // which happens once the server has revoked the link.
    await expect(confirm).toBeHidden();
    await expect(record).toHaveCount(0);
    await visitor.reload();
    await expect(
      visitor.getByRole("heading", { name: "Share unavailable" }),
    ).toBeVisible();
    expect(
      (await anonymous.request.get(`/api/share/${token}?download=1`)).status(),
    ).toBe(404);
    const expiring = await rpc.shares.create.mutate({
      path: folder,
      expiresAt: Date.now() + 2000,
    });
    expect(
      (await anonymous.request.get(`/api/share/${expiring.token}`)).status(),
    ).toBe(200);
    await expect
      .poll(
        async () =>
          (
            await anonymous.request.get(`/api/share/${expiring.token}`)
          ).status(),
        { timeout: 5000 },
      )
      .toBe(404);
  } finally {
    await anonymous.close();
  }
});

test("someone who may share a folder, but is not an administrator, shares it with a group", async ({
  page,
  browser,
  context,
  isMobile,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `sharer-${suffix}@nimbus.test`;
  const created = await context.request.post("/api/auth/admin/create-user", {
    headers: { Origin: origin },
    data: { name: "Lee Sharer", email, password, role: "user" },
  });
  expect(created.ok()).toBe(true);
  const body: unknown = await created.json();
  const id =
    typeof body === "object" &&
    body !== null &&
    "user" in body &&
    typeof body.user === "object" &&
    body.user !== null &&
    "id" in body.user &&
    typeof body.user.id === "string"
      ? body.user.id
      : null;
  if (!id) throw new Error("Creating the member returned no user id.");
  const rpc = await client(context);
  const folder = `group-share-${suffix}`;
  const group = `Reviewers ${suffix}`;
  await rpc.files.createFolder.mutate({ name: folder });
  await rpc.access.saveGroup.mutate({ name: group, memberIds: [] });
  await rpc.access.grant.mutate({
    path: folder,
    subject: { type: "user", id },
    permission: "admin",
  });
  const member = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize(),
  });
  try {
    const sharer = await member.newPage();
    await login(sharer, email);
    await sharer.goto("/shared");
    await action(sharer, folder, "Share", isMobile);
    const dialog = sharer.getByRole("dialog", { name: new RegExp(folder) });
    await dialog
      .getByRole("combobox", { name: "Add people or groups" })
      .fill(group);
    await sharer.getByRole("option", { name: group }).click();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    // The grant is listed by the group's name, which is all a non-administrator is told.
    await expect(
      dialog.getByRole("button", {
        name: `Access for ${group}: View and download`,
      }),
    ).toBeVisible();
  } finally {
    await member.close();
  }
});

test("a dead link says why it stopped, without naming what it shared", async ({
  context,
  browser,
}) => {
  const folder = `dead-link-secret-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const anonymous = await browser.newContext({ storageState: undefined });
  const visitor = await anonymous.newPage();
  // The page and the endpoint say the same thing, and neither names the folder.
  const expectDead = async (token: string, message: string) => {
    const response = await anonymous.request.get(`/api/share/${token}`);
    expect(response.status()).toBe(404);
    expect(await response.json()).toEqual({ error: message });
    await visitor.goto(`/s/${token}`);
    await expect(
      visitor.getByRole("heading", { name: "Share unavailable" }),
    ).toBeVisible();
    await expect(visitor.getByRole("alert")).toHaveText(message);
    await expect(visitor).toHaveTitle("Nimbus");
    expect(await visitor.locator("body").innerText()).not.toContain(folder);
  };
  try {
    const revoked = await rpc.shares.create.mutate({
      path: folder,
      expiresAt: null,
    });
    const id = (await rpc.shares.list.query()).find(
      (share) => share.kind === "managed" && share.token === revoked.token,
    )?.id;
    expect(id).toBeDefined();
    await rpc.shares.revoke.mutate({ id: id ?? "" });
    await expectDead(
      revoked.token,
      "The person who shared this link turned it off, so it no longer opens. Ask them for a new link if you still need it.",
    );

    // A token never issued reads like any other unknown one, revealing nothing.
    await expectDead(
      revoked.token.replace(/^./, (first) => (first === "a" ? "b" : "a")),
      "This link does not open. Check that you have the whole address, or ask the person who shared it for a new link.",
    );

    const limited = await rpc.shares.create.mutate({
      path: folder,
      expiresAt: null,
      maxDownloads: 1,
    });
    expect(
      (
        await anonymous.request.get(`/api/share/${limited.token}?download=1`)
      ).status(),
    ).toBe(200);
    await expectDead(
      limited.token,
      "This link has been opened as many times as it allows, so it no longer works. Ask the person who shared it for a new link.",
    );

    // A password does not hide that the link has expired, as before.
    const expiring = await rpc.shares.create.mutate({
      path: folder,
      expiresAt: Date.now() + 1500,
      password: "dead-link-password",
    });
    await expect
      .poll(
        async () =>
          (
            await anonymous.request.get(`/api/share/${expiring.token}`)
          ).status(),
        { timeout: 10_000 },
      )
      .toBe(404);
    await expectDead(
      expiring.token,
      "This link has expired, so it no longer opens. Ask the person who shared it for a new link.",
    );
  } finally {
    await anonymous.close();
  }
});

test("a public folder link lists its folders first, then its files, each by name", async ({
  page,
  context,
}) => {
  const folder = `order-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  // Made out of order, so the folder's own order on disk cannot pass for the listing's.
  const root = await dataRoot();
  await writeFile(path.join(root, folder, "b.txt"), "b");
  await rpc.files.createFolder.mutate({ path: folder, name: "Zed" });
  await writeFile(path.join(root, folder, "c.txt"), "c");
  await writeFile(path.join(root, folder, "a.txt"), "a");
  await rpc.files.createFolder.mutate({ path: folder, name: "Alpha" });
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
  });
  await page.goto(`/s/${token}`);
  await expect(page.getByRole("main").getByRole("listitem")).toHaveText([
    "Alpha",
    "Zed",
    "a.txt",
    "b.txt",
    "c.txt",
  ]);
});

test("a public image link shows the image the page arrived with, downloaded once", async ({
  page,
  context,
}) => {
  const folder = `image-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  await sharp({
    create: { width: 640, height: 320, channels: 3, background: "#4477aa" },
  })
    .png()
    .toFile(path.join(await dataRoot(), folder, "photo.png"));
  const { token } = await rpc.shares.create.mutate({
    path: `${folder}/photo.png`,
    expiresAt: null,
  });
  const downloads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/share/${token}`)
      downloads.push(request.url());
  });
  // The image the server rendered, marked before any script runs, is the one that shows.
  await page.addInitScript(() =>
    document.addEventListener("DOMContentLoaded", () =>
      document.querySelector("main img")?.setAttribute("data-served", ""),
    ),
  );
  await page.goto(`/s/${token}`);
  const image = page.getByRole("main").getByRole("img", { name: "photo.png" });
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("data-served", "");
  // Shown for a moment, nothing replaces it or asks for it again.
  await page.waitForTimeout(1000);
  await expect(image).toHaveAttribute("data-served", "");
  expect(downloads).toHaveLength(1);
});

test("a public folder link draws each item's icon by its type, as the app does, from its first paint", async ({
  page,
  context,
}) => {
  const folder = `icons-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  await rpc.files.createFolder.mutate({ path: folder, name: "Design" });
  const root = await dataRoot();
  // Files without thumbnails, which their icons stand in for.
  await writeFile(path.join(root, folder, "main.ts"), "export {};");
  await writeFile(path.join(root, folder, "notes.md"), "# Notes");
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
  });
  const icons = {
    Design: "lucide-folder",
    "main.ts": "lucide-file-code",
    "notes.md": "lucide-file-pen-line",
  };
  // The page the server sends draws them before any script runs.
  const served = await (await page.request.get(`/s/${token}`)).text();
  for (const icon of Object.values(icons)) expect(served).toContain(icon);
  // And they stay once its scripts run: the very icons it arrived with, never drawn again.
  await page.addInitScript(() => {
    const redrawn: string[] = [];
    Object.assign(window, { redrawnIcons: redrawn });
    new MutationObserver((changes) => {
      for (const change of changes)
        for (const node of change.removedNodes) {
          const item =
            change.target instanceof Element
              ? change.target.closest("main li")
              : null;
          if (
            item &&
            node instanceof Element &&
            (node.matches("svg") || node.querySelector("svg"))
          )
            redrawn.push(item.textContent ?? "");
        }
    }).observe(document, { subtree: true, childList: true });
  });
  await page.goto(`/s/${token}`);
  await page.waitForFunction(() =>
    performance
      .getEntriesByType("resource")
      .some((entry) => /\/nimbus-icon[^/]*\.(js|tsx)$/.test(entry.name)),
  );
  for (const [name, icon] of Object.entries(icons))
    await expect(
      page
        .getByRole("main")
        .getByRole("listitem")
        .filter({ hasText: name })
        .locator(`svg.${icon}`),
    ).toBeVisible();
  // Shown for a moment after hydrating, nothing replaces them.
  await page.waitForTimeout(1000);
  expect(
    await page.evaluate(() => {
      const redrawn: unknown = Reflect.get(window, "redrawnIcons");
      return Array.isArray(redrawn) ? redrawn.map(String) : null;
    }),
  ).toEqual([]);
});

test("a public folder link with many items shows every item's icon before its own code runs", async ({
  page,
  context,
}) => {
  const folder = `many-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const root = await dataRoot();
  // Enough items that the server sends parts of the page after the rest, which a script of
  // the page's own puts in place.
  for (let index = 10; index < 90; index++)
    await writeFile(path.join(root, folder, `notes-${index}.md`), "# Notes");
  const { token } = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
  });
  const entry = /\/(assets\/share-[^/]+\.js|client\/share-main\.tsx)$/;
  await page.route(entry, (route) => route.abort());
  await page.goto(`/s/${token}`);
  await expect(
    page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: "notes-89.md" })
      .locator("svg.lucide-file-pen-line"),
  ).toBeVisible();
});

test("the theme button's icon sits in its middle, and the button in the middle of the header, in both themes, open or closed", async ({
  page,
  context,
}) => {
  const folder = `theme-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const share = await rpc.shares.create.mutate({
    path: folder,
    expiresAt: null,
  });
  const request = await rpc.fileRequests.create.mutate({
    path: folder,
    note: "",
    expiresAt: null,
    maxFileBytes: null,
    maxFiles: null,
    maxTotalBytes: null,
  });
  // How far, in pixels, the shown icon's middle is from the button's, and the button's from the
  // middle of the header above its bottom line.
  const offsets = (icon: string) =>
    page.evaluate((icon) => {
      const button = document.querySelector(
        'button[aria-label="Toggle theme"]',
      );
      const shown = button?.querySelector(`svg.${icon}`);
      const header = button?.closest("header");
      if (!button || !shown || !header) return null;
      const middle = (rect: DOMRect) => ({
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      });
      const box = middle(button.getBoundingClientRect());
      const glyph = middle(shown.getBoundingClientRect());
      const bar = header.getBoundingClientRect().top + header.clientHeight / 2;
      const round = (value: number) => Math.round(Math.abs(value));
      return [
        round(glyph.x - box.x),
        round(glyph.y - box.y),
        round(box.y - bar),
      ];
    }, icon);
  for (const link of [`/s/${share.token}`, `/r/${request.token}`])
    for (const [scheme, icon] of [
      ["light", "lucide-sun"],
      ["dark", "lucide-moon"],
    ] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(link);
      const toggle = page.getByRole("button", { name: "Toggle theme" });
      await expect(toggle).toBeVisible();
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${scheme}\\b`),
      );
      await expect.poll(() => offsets(icon)).toEqual([0, 0, 0]);
      await toggle.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect.poll(() => offsets(icon)).toEqual([0, 0, 0]);
    }
});
