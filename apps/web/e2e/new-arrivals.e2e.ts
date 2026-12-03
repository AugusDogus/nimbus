import { randomUUID } from "node:crypto";
import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { UserPreferences } from "@nimbus/api/context";
import { FileListing } from "@nimbus/api/file-listing";
import {
  expectArrived,
  asMember,
  client,
  test,
  watchArrivals,
  whenCanCreate,
} from "./helpers";

/**
 * What New makes or the person drops is scrolled into view where it lands and highlighted there,
 * also far down a folder too long to draw every row: past 300 items a listing draws only the rows
 * near what is shown, so the new item would not be on the page at all.
 */

/** Items a folder holds before New adds one: more than a listing draws at once. */
const filled = 420;

/** Fills `path` with folders named to sort before what the test makes, before any page shows it. */
async function fill(context: BrowserContext, path: string) {
  const rpc = await client(context);
  for (let start = 0; start < filled; start += 60)
    await Promise.all(
      Array.from({ length: Math.min(60, filled - start) }, (_, offset) =>
        rpc.files.createFolder.mutate({
          path,
          name: `Folder ${String(start + offset).padStart(3, "0")}`,
        }),
      ),
    );
}

async function prefer(
  context: BrowserContext,
  preferences: Pick<UserPreferences, "view" | "groupLists">,
) {
  await (
    await client(context)
  ).prefs.set.mutate({
    sortField: "name",
    sortDirection: "asc",
    listGrouping: {},
    ...preferences,
  });
}

const newButton = (page: Page, isMobile: boolean) =>
  page.getByRole("button", {
    name: isMobile ? "New file or folder" : "New",
    exact: true,
  });

const newItem = (page: Page, isMobile: boolean, name: string) =>
  page.getByRole(isMobile ? "button" : "menuitem", { name, exact: true });

async function uploadNew(page: Page, isMobile: boolean, name: string) {
  await whenCanCreate(page);
  const chooser = page.waitForEvent("filechooser");
  await newButton(page, isMobile).click();
  await newItem(page, isMobile, "Upload file").click();
  await (
    await chooser
  ).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
}

/** Drops a text file named `name` from the computer onto `target`. */
async function dropFile(target: Locator, name: string) {
  const files = await target.page().evaluateHandle((name) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([name], name, { type: "text/plain" }));
    return transfer;
  }, name);
  await target.dispatchEvent("dragover", { dataTransfer: files });
  await target.dispatchEvent("drop", { dataTransfer: files });
  await files.dispose();
}

/**
 * The item is on screen, uncovered by the page's sticky header, and was highlighted. A toast may
 * pass over it for a moment as it slides in.
 */
async function expectShown(page: Page, name: string) {
  const row = page
    .locator(`[data-entry-name="${name}"]`)
    .filter({ visible: true });
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      row.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const [hit] = document
          .elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          .filter((under) => !under.closest('[data-slot="toast"]'));
        return hit !== undefined && element.contains(hit);
      }),
    )
    .toBe(true);
  await expectArrived(page, name);
}

test("New folder from Recent scrolls Files to it, far down a long home", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const { member, memberContext, home } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [],
  );
  try {
    await fill(memberContext, home);
    await prefer(memberContext, { view: "list", groupLists: true });
    await member.goto("/recent");
    await expect(
      member.getByRole("heading", { name: "Recent", exact: true }),
    ).toBeVisible();
    await watchArrivals(member);
    await whenCanCreate(member);
    await newButton(member, isMobile).click();
    await newItem(member, isMobile, "New folder").click();
    const dialog = member.getByRole("dialog", {
      name: "New folder",
      exact: true,
    });
    await dialog.getByRole("textbox").fill("Zed");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expectShown(member, "Zed");
  } finally {
    await memberContext.close();
  }
});

test("Upload file from Starred scrolls Files' grid to it, far down a long home", async ({
  page,
  context,
  browser,
  isMobile,
}) => {
  const { member, memberContext, home } = await asMember(
    browser,
    context,
    page,
    isMobile,
    [],
  );
  try {
    await fill(memberContext, home);
    await prefer(memberContext, { view: "grid", groupLists: true });
    await member.goto("/starred");
    await expect(
      member.getByRole("heading", { name: "Starred", exact: true }),
    ).toBeVisible();
    await watchArrivals(member);
    await uploadNew(member, isMobile, "Report.txt");
    await expectShown(member, "Report.txt");
  } finally {
    await memberContext.close();
  }
});

test("Upload file inside a long folder scrolls to it, far down", async ({
  page,
  context,
  isMobile,
}) => {
  const folder = `long-${randomUUID().slice(0, 8)}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  await fill(context, folder);
  await prefer(context, { view: "list", groupLists: false });
  await page.goto(`/browse/${folder}`);
  await expect(
    page.locator('[data-entry-name="Folder 000"]').filter({ visible: true }),
  ).toBeVisible();
  await watchArrivals(page);
  await uploadNew(page, isMobile, "Zed.txt");
  await expectShown(page, "Zed.txt");
});

// The toast may come before the listing shows the upload, or after: the listing can learn of the
// file before the upload's last response, which the toast waits for.
for (const order of ["toast first", "listing first"] as const)
  test(`Upload file at the end of a folder shows it clear of the upload's toast, ${order}`, async ({
    page,
    context,
    isMobile,
  }) => {
    const rpc = await client(context);
    const folder = `end-${randomUUID().slice(0, 8)}`;
    await rpc.files.createFolder.mutate({ name: folder });
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        rpc.files.createFolder.mutate({
          path: folder,
          name: `Folder ${String(index).padStart(2, "0")}`,
        }),
      ),
    );
    await prefer(context, { view: "list", groupLists: false });
    const listed = Promise.withResolvers<void>();
    if (order === "listing first")
      // The request carrying the file's bytes answers only once the listing holds it.
      await page.route("**/api/upload**", async (route) => {
        if (!route.request().postDataBuffer()?.length) return route.fallback();
        const response = await route.fetch();
        await listed.promise;
        await route.fulfill({ response });
      });
    await page.goto(`/browse/${folder}`);
    await expect(
      page.locator('[data-entry-name="Folder 00"]').filter({ visible: true }),
    ).toBeVisible();
    await watchArrivals(page);
    await uploadNew(page, isMobile, "Zed.txt");
    const toast = page.locator('[data-slot="toast"]', {
      hasText: "Uploaded 1 file",
    });
    const row = page
      .locator('[data-entry-name="Zed.txt"]')
      .filter({ visible: true });
    if (order === "listing first") {
      await expect(row).toBeAttached();
      await expect(toast).toHaveCount(0);
      listed.resolve();
    }
    await expect(toast).toBeVisible();
    await expect(row).toBeInViewport({ ratio: 1 });
    await expectArrived(page, "Zed.txt");
    // Once the page has settled where it scrolled, the toast is below the row, not over it.
    await expect
      .poll(async () => {
        const [item, cover] = await Promise.all([
          row.boundingBox(),
          toast.boundingBox(),
        ]);
        return item && cover ? cover.y - (item.y + item.height) : null;
      })
      .toBeGreaterThanOrEqual(0);
    // The room kept for the toast stays once it goes, so nothing moves.
    const before = await row.boundingBox();
    // A tap leaves the pointer where it was, which may be over the toast, holding its time.
    await page.mouse.move(1, 1);
    await expect(toast).toBeHidden();
    expect(await row.boundingBox()).toEqual(before);
  });

test.describe("files dropped from the computer", () => {
  test.skip(({ isMobile }) => isMobile, "Phones have nothing to drag from.");

  test("onto a long folder scroll to what arrives, far down", async ({
    page,
    context,
  }) => {
    const folder = `long-${randomUUID().slice(0, 8)}`;
    await (await client(context)).files.createFolder.mutate({ name: folder });
    await fill(context, folder);
    await prefer(context, { view: "list", groupLists: false });
    await page.goto(`/browse/${folder}`);
    await expect(
      page.locator('[data-entry-name="Folder 000"]').filter({ visible: true }),
    ).toBeVisible();
    await whenCanCreate(page);
    await watchArrivals(page);
    // Dropped on the page around the listing, which takes it into the folder shown.
    await dropFile(
      page.getByRole("button", { name: "Sort files", exact: true }),
      "Zed.txt",
    );
    await expectShown(page, "Zed.txt");
  });

  test("onto a folder's row highlight that folder, staying where they are", async ({
    page,
    context,
  }) => {
    const rpc = await client(context);
    const folder = `drop-${randomUUID().slice(0, 8)}`;
    await rpc.files.createFolder.mutate({ name: folder });
    await rpc.files.createFolder.mutate({ path: folder, name: "Design" });
    await prefer(context, { view: "list", groupLists: false });
    await page.goto(`/browse/${folder}`);
    const row = page
      .locator('[data-entry-name="Design"]')
      .filter({ visible: true });
    await whenCanCreate(page);
    await watchArrivals(page);
    await dropFile(row, "Budget.txt");
    await expect
      .poll(async () =>
        FileListing.entries(
          await rpc.files.list.query({ path: `${folder}/Design` }),
        ).map((item) => item.name),
      )
      .toEqual(["Budget.txt"]);
    await expectShown(page, "Design");
    await expect(page).toHaveURL(new RegExp(`/browse/${folder}$`));
  });

  test("into a split pane scroll that pane to what arrives, far down", async ({
    page,
    context,
  }) => {
    const rpc = await client(context);
    const root = `split-${randomUUID().slice(0, 8)}`;
    await rpc.files.createFolder.mutate({ name: root });
    for (const name of ["Short", "Long"])
      await rpc.files.createFolder.mutate({ path: root, name });
    await fill(context, `${root}/Long`);
    await prefer(context, { view: "list", groupLists: false });
    await page.goto(
      `/browse/${root}/Short?right=${encodeURIComponent(`${root}/Long`)}&active=left&ratio=50`,
    );
    const right = page.locator('[data-pane="right"]');
    await expect(
      right.locator('[data-entry-name="Folder 000"]').filter({ visible: true }),
    ).toBeVisible();
    await watchArrivals(page);
    await dropFile(right, "Zed.txt");
    await expectShown(page, "Zed.txt");
    await expect(page).toHaveURL(/active=left/);
  });
});
