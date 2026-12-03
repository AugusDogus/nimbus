import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { client, createFolder, newestFirst, password, test } from "./helpers";
import { FileListing } from "@nimbus/api/file-listing";

test("settings replaces the drive shell and keeps its sections independently navigable", async ({
  page,
  isMobile,
}, testInfo) => {
  await page.goto("/settings");
  await expect(page).toHaveURL("/settings/appearance");
  await expect(
    page.getByRole("heading", { name: "Appearance", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Current password", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Device name", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: "Search files", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New file or folder", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Storage usage", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("settings-appearance.png"),
    animations: "disabled",
  });

  for (const [name, href] of [
    ["Account", "/settings/account"],
    ["WebDAV", "/settings/webdav"],
    ["Users & groups", "/settings/admin"],
    ["Licenses", "/settings/licenses"],
    ["Appearance", "/settings/appearance"],
  ]) {
    if (isMobile)
      await page
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
    const nav = page.getByRole("navigation", { name: "Settings", exact: true });
    const link = nav.getByRole("link", { name, exact: true });
    await link.focus();
    await link.press("Enter");
    await expect(page).toHaveURL(href);
    await expect(
      page.getByRole("heading", { name, exact: true, level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("navigation", {
        name: "Settings breadcrumb",
        exact: true,
      }),
    ).toContainText(name);
    if (isMobile)
      await expect(
        page.getByRole("dialog", { name: "Sidebar", exact: true }),
      ).toBeHidden();
    else await expect(link).toHaveAttribute("aria-current", "page");
    await page.reload();
    await expect(
      page.getByRole("heading", { name, exact: true, level: 1 }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
  if (isMobile)
    await page
      .getByRole("button", { name: "Toggle Sidebar", exact: true })
      .click();
  await page.screenshot({
    path: testInfo.outputPath("settings-navigation.png"),
    animations: "disabled",
  });
  await page.getByRole("link", { name: "Back to files", exact: true }).click();
  await expect(page).toHaveURL("/");
  await expect(
    page.getByRole("combobox", { name: "Search files", exact: true }),
  ).toBeVisible();
});

test("direct settings links require sign-in", async ({ account, browser }) => {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await context.newPage();
    await page.goto("/settings/account?tab=1");
    await expect(page).toHaveURL(
      "/login?callbackURL=%2Fsettings%2Faccount%3Ftab%3D1",
    );
    // Signing in returns to the page that was asked for.
    await page.getByLabel("Email", { exact: true }).fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("/settings/account?tab=1");
  } finally {
    await context.close();
  }
});

test("queued uploads keep their destination while visiting settings", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `settings-upload-${randomUUID()}`;
  const rpc = await client(context);
  // Its own items in the drive root, which other tests fill too, are listed first.
  await newestFirst(context);
  await page.goto("/");
  await createFolder(page, folder, isMobile);
  await page.getByRole("link", { name: folder, exact: true }).click();
  await expect(page).toHaveURL(`/browse/${folder}`);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await page.route("**/api/upload**", async (route) => {
    // Small uploads send their bytes with the creation POST; larger ones use PATCH.
    if (["POST", "PATCH"].includes(route.request().method())) {
      started.resolve();
      await resume.promise;
    }
    await route.continue();
  });
  const files = ["first.txt", "second.txt"];
  try {
    await page.locator('input[type="file"]').setInputFiles(
      files.map((name) => ({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from(`Contents of ${name}`),
      })),
    );
    await started.promise;
    if (isMobile)
      await page
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL("/settings/appearance");
    await expect(
      page.getByRole("button", { name: "Cancel upload", exact: true }),
    ).toBeVisible();
    resume.resolve();
    await expect
      .poll(async () =>
        FileListing.entries(await rpc.files.list.query({ path: folder }))
          .map((file) => file.name)
          .sort(),
      )
      .toEqual(files);
    await expect(
      page.getByRole("button", { name: "Cancel upload", exact: true }),
    ).toHaveCount(0);
    for (const name of files) {
      const response = await context.request.get(
        `/api/files/download?path=${encodeURIComponent(`${folder}/${name}`)}`,
      );
      expect(response.status()).toBe(200);
      expect(await response.text()).toBe(`Contents of ${name}`);
    }
  } finally {
    resume.resolve();
  }
});

test("Users & groups holds its place while its lists load", async ({
  page,
}) => {
  await page.goto("/settings/admin");
  await expect(page.getByRole("list", { name: "Users" })).toBeVisible();
  await expect(
    page
      .getByRole("list", { name: "Groups" })
      .or(page.getByText("No groups yet", { exact: true })),
  ).toBeVisible();
  // Every shift since the page opened, as Cumulative Layout Shift sums them.
  const shift = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let total = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries())
            if (
              "value" in entry &&
              typeof entry.value === "number" &&
              !("hadRecentInput" in entry && entry.hadRecentInput === true)
            )
              total += entry.value;
        }).observe({ type: "layout-shift", buffered: true });
        setTimeout(() => resolve(total), 1_000);
      }),
  );
  expect(shift).toBeLessThan(0.02);
});
