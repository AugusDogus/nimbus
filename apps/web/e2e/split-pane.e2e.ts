import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, type Locator, type Page } from "@playwright/test";
import { FileListing } from "@nimbus/api/file-listing";
import { SplitRoom } from "../app/drive/files/split-room";
import { client, test, whenCanCreate } from "./helpers";

const leftPane = (page: Page) => page.locator('[data-pane="left"]');
const rightPane = (page: Page) => page.locator('[data-pane="right"]');
const entry = (pane: Locator, name: string) =>
  pane.locator(`[data-entry-name="${name}"]`);

/** Folders a test made at the drive root, put in trash once it ends, so runs do not pile up. */
const leftAtRoot: string[] = [];
test.afterEach(async ({ context }) => {
  const rpc = await client(context);
  for (const path of leftAtRoot.splice(0))
    await rpc.files.delete.mutate({ path }).catch(() => undefined);
});

/**
 * A folder of its own at the drive root holding `Projects` (two folders and two notes) and
 * `Archive` (a year folder and a report that clashes with the one in Projects).
 */
async function seed(page: Page) {
  const rpc = await client(page.context());
  const root = `split-${randomUUID()}`;
  leftAtRoot.push(root);
  await rpc.files.createFolder.mutate({ name: root });
  for (const name of ["Projects", "Archive"])
    await rpc.files.createFolder.mutate({ path: root, name });
  for (const name of ["Client Alpha", "Client Beta"])
    await rpc.files.createFolder.mutate({ path: `${root}/Projects`, name });
  await rpc.files.createFolder.mutate({
    path: `${root}/Archive`,
    name: "2025",
  });
  const names = async (path: string) =>
    FileListing.entries(await rpc.files.list.query({ path })).map(
      (item) => item.name,
    );
  return { rpc, root, names };
}

/** Puts a text file into `folder` through the upload endpoint the page uses. */
async function putFile(page: Page, folder: string, name: string, body: string) {
  await page.goto(`/browse/${folder}`);
  await whenCanCreate(page);
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(body) });
  await expect(page.locator(`[data-entry-name="${name}"]`)).toBeVisible();
}

const splitHref = (root: string, active: "left" | "right" = "left") =>
  `/browse/${root}/Projects?right=${encodeURIComponent(`${root}/Archive`)}&active=${active}&ratio=50`;

test.describe("split view on a wide screen", () => {
  test.skip(({ isMobile }) => isMobile, "Phones show one folder at a time.");

  test("opens beside the folder, browses and selects each pane on its own, and closes to the active pane", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(`/browse/${root}/Projects`);
    await page.getByRole("button", { name: "Split view" }).click();
    // The right pane starts at the same folder.
    await expect(page).toHaveURL(
      new RegExp(`right=${encodeURIComponent(`${root}/Projects`)}`),
    );
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    // A wide screen has room for both panes beside the open sidebar.
    await expect(
      page.locator('[data-slot="sidebar"][data-state]'),
    ).toHaveAttribute("data-state", "expanded");

    await rightPane(page).getByRole("button", { name: "Up one level" }).click();
    await entry(rightPane(page), "Archive").click();
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
    await expect(page).toHaveURL(splitHref(root, "right"));
    await expect(rightPane(page)).toHaveAttribute(
      "aria-label",
      "Right pane (active)",
    );

    // Selecting in one pane leaves the other's selection alone.
    await entry(leftPane(page), "Client Beta").click({
      modifiers: ["ControlOrMeta"],
    });
    await expect(leftPane(page).getByText("1 selected")).toBeVisible();
    await expect(
      rightPane(page).getByRole("toolbar", { name: "Selected items" }),
    ).toHaveCount(0);
    await expect(leftPane(page)).toHaveAttribute(
      "aria-label",
      "Left pane (active)",
    );
    // Each pane's Back returns that pane alone, the way it came: up, then into Archive.
    await rightPane(page).getByRole("button", { name: "Back" }).click();
    await expect(entry(rightPane(page), "Projects")).toBeVisible();
    await rightPane(page).getByRole("button", { name: "Back" }).click();
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    await expect(
      rightPane(page).getByRole("button", { name: "Back" }),
    ).toBeDisabled();
    await expect(leftPane(page).getByText("1 selected")).toBeVisible();

    // Closing a pane keeps the other one's folder. The selection bar covers the pane's header.
    await entry(rightPane(page), "Client Alpha").click();
    await leftPane(page)
      .getByRole("button", { name: "Clear selection" })
      .click();
    await leftPane(page)
      .getByRole("button", { name: "Close this pane" })
      .click();
    await expect(page).toHaveURL(`/browse/${root}/Projects/Client%20Alpha`);
    await expect(page.locator("[data-pane]")).toHaveCount(0);
    await expect(page.getByText("This folder is empty")).toBeVisible();
  });

  test("opens on a listed folder with its rows at once, keeping the first listing, after one load", async ({
    page,
  }) => {
    const { root } = await seed(page);
    const scripts: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "script")
        scripts.push(new URL(request.url()).pathname);
    });
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    const listing = await page.getByRole("grid").elementHandle();
    // Records any moment the split shows a loading state or a pane without its rows.
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { splitStates: seen });
      new MutationObserver(() => {
        const right = document.querySelector('[data-pane="right"]');
        if (!right) return;
        if (document.querySelector('[data-slot="skeleton"]'))
          seen.push("loading");
        if (!right.querySelector("[data-entry-name]"))
          seen.push("right pane without rows");
      }).observe(document.body, { childList: true, subtree: true });
    });

    await page.getByRole("button", { name: "Split view" }).click();
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    expect(
      await page.evaluate(() =>
        "splitStates" in window ? window.splitStates : null,
      ),
    ).toEqual([]);
    // The first folder's listing is the one it had, not a new one.
    expect(await listing?.evaluate((grid) => grid.isConnected)).toBe(true);
    // The split view's code is one load: its own file, with no opener loaded before it.
    expect(
      scripts.filter((path) => /\/split-view[-.]/.test(path)),
    ).toHaveLength(1);
    expect(scripts.filter((path) => /\/open-split[-.]/.test(path))).toEqual([]);

    // Closing keeps the same listing too.
    await page.getByRole("button", { name: "Split view" }).click();
    await expect(page.locator("[data-pane]")).toHaveCount(0);
    expect(await listing?.evaluate((grid) => grid.isConnected)).toBe(true);
  });

  test("opens when the toggle is used before the split view's code has arrived", async ({
    page,
  }) => {
    const { root } = await seed(page);
    // Holds the split view's code back, so the click comes before any preload has finished.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/split-view[-.]/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    await page.getByRole("button", { name: "Split view" }).click();
    // Nothing changes until the code is here; then the split opens as usual.
    await expect(page.locator("[data-pane]")).toHaveCount(0);
    release();
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
  });

  test("shows both panes when another page opens a split address", async ({
    page,
  }) => {
    const { root } = await seed(page);
    // With the split view's code loaded, the page and its split mount together.
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await page
      .getByRole("link", { name: "Shared", exact: true })
      .first()
      .click();
    await expect(page).toHaveURL(/\/shared/);
    await page.goBack();
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
  });

  test("names the active pane, not only colours it", async ({ page }) => {
    const { root } = await seed(page);
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Left pane (active)", exact: true }),
    ).toHaveAttribute("aria-current", "true");
    const right = page.getByRole("region", { name: "Right pane", exact: true });
    await expect(right).toBeVisible();
    await expect(right).not.toHaveAttribute("aria-current", /.*/);

    await entry(rightPane(page), "2025").click({
      modifiers: ["ControlOrMeta"],
    });
    await expect(
      page.getByRole("region", { name: "Right pane (active)", exact: true }),
    ).toHaveAttribute("aria-current", "true");
    await expect(
      page.getByRole("region", { name: "Left pane", exact: true }),
    ).toBeVisible();
  });

  test("folds the sidebar when only that makes room for both panes, and opens it when the split closes", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    const sidebar = page.locator('[data-slot="sidebar"][data-state]');
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
    const toggle = page.getByRole("button", { name: "Split view" });

    await toggle.click();
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await expect(page.locator("[data-pane]")).toHaveCount(2);
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    // Opening the drive root in a pane keeps the split, and the sidebar folded.
    await leftPane(page).getByRole("link", { name: "Files" }).click();
    await expect(page).toHaveURL(/\/\?right=/);
    await expect(page.locator("[data-pane]")).toHaveCount(2);
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");

    await toggle.click();
    await expect(page.locator("[data-pane]")).toHaveCount(0);
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
  });

  test("searching from a split view keeps it: a folder opened from the results goes to the active pane", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(splitHref(root, "right"));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    const box = page.getByRole("combobox", { name: "Search files" });
    const result = page.locator(`[data-entry-name="${root}"]`);
    // New folders reach the search index asynchronously.
    await expect(async () => {
      await box.fill(root);
      await box.press("Enter");
      await expect(result).toBeVisible({ timeout: 2_000 });
    }).toPass();
    await expect(page).toHaveURL(/\/search\?.*left=/);
    await expect(
      page.getByText("Folders open in the right pane of your split view."),
    ).toBeVisible();

    await result.click();
    await expect(page).toHaveURL(
      `/browse/${root}/Projects?right=${encodeURIComponent(root)}&active=right&ratio=50`,
    );
    await expect(entry(rightPane(page), "Archive")).toBeVisible();
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
  });

  test("restores both panes on reload and with Back and Forward", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(splitHref(root));
    await entry(leftPane(page), "Client Alpha").click();
    await expect(page).toHaveURL(
      new RegExp(`/browse/${root}/Projects/Client%20Alpha\\?right=`),
    );
    await page.reload();
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect(
      leftPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    await page.goBack();
    await expect(entry(leftPane(page), "Client Beta")).toBeVisible();
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await page.goForward();
    await expect(
      leftPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    // An address without split params shows one folder, as before.
    await page.goto(`/browse/${root}/Projects`);
    await expect(
      page.locator('[data-entry-name="Client Alpha"]'),
    ).toBeVisible();
    await expect(page.locator("[data-pane]")).toHaveCount(0);
  });

  test("moves by dragging to the other pane and copies with Ctrl, with Undo and the clash choices", async ({
    page,
  }) => {
    const { root, names } = await seed(page);
    await putFile(page, `${root}/Projects`, "Notes.txt", "Draft notes");
    await putFile(page, `${root}/Projects`, "Report.txt", "Project report");
    await putFile(page, `${root}/Archive`, "Report.txt", "Archived report");
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    const target = await rightPane(page).boundingBox();
    if (!target) throw new Error("The right pane has no box to drop on.");
    // Below the pane's rows and above where reports appear.
    const emptySpace = {
      x: target.x + target.width / 3,
      y: target.y + target.height * 0.6,
    };

    await entry(leftPane(page), "Notes.txt").hover();
    await page.mouse.down();
    await page.mouse.move(emptySpace.x, emptySpace.y, { steps: 6 });
    await page.mouse.move(emptySpace.x + 10, emptySpace.y, { steps: 2 });
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Move “Notes.txt” to “Archive” · Esc to cancel" }),
    ).toBeVisible();
    await page.mouse.up();
    await expect(entry(rightPane(page), "Notes.txt")).toBeVisible();
    await expect(entry(leftPane(page), "Notes.txt")).toHaveCount(0);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(entry(leftPane(page), "Notes.txt")).toBeVisible();
    await expect(entry(rightPane(page), "Notes.txt")).toHaveCount(0);

    // Holding Ctrl copies; the taken name opens the choices instead of being renamed unasked.
    await entry(leftPane(page), "Report.txt").hover();
    await page.mouse.down();
    await page.keyboard.down("Control");
    await page.mouse.move(emptySpace.x, emptySpace.y, { steps: 6 });
    await page.mouse.move(emptySpace.x + 10, emptySpace.y, { steps: 2 });
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Copy “Report.txt” to “Archive” · Esc to cancel" }),
    ).toBeVisible();
    await page.mouse.up();
    await page.keyboard.up("Control");
    const picker = page.locator("[data-picker]");
    await expect(
      picker.getByText("“Report.txt” is already in Archive"),
    ).toBeVisible();
    await picker
      .getByRole("button", { name: "Keep both", exact: true })
      .click();
    await expect(entry(rightPane(page), "Report (1).txt")).toBeVisible();
    // A copy leaves the original where it was.
    await expect(entry(leftPane(page), "Report.txt")).toBeVisible();
    expect(await names(`${root}/Archive`)).toEqual(
      expect.arrayContaining(["Report.txt", "Report (1).txt"]),
    );
  });

  test("moves and copies the selection to the other pane from the selection bar and the keyboard", async ({
    page,
  }) => {
    const { root, names } = await seed(page);
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();

    await entry(leftPane(page), "Client Alpha").click({
      modifiers: ["ControlOrMeta"],
    });
    const bar = leftPane(page).getByRole("toolbar", { name: "Selected items" });
    await bar.getByRole("button", { name: "Copy to Archive" }).click();
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
    await bar.getByRole("button", { name: "Clear selection" }).click();

    await entry(leftPane(page), "Client Beta").click({
      modifiers: ["ControlOrMeta"],
    });
    await bar.getByRole("button", { name: "Move to Archive" }).click();
    await expect(entry(rightPane(page), "Client Beta")).toBeVisible();
    await expect(entry(leftPane(page), "Client Beta")).toHaveCount(0);
    expect(await names(`${root}/Archive`)).toEqual(
      expect.arrayContaining(["2025", "Client Alpha", "Client Beta"]),
    );

    // A backslash moves focus to the other pane, which becomes active; a bar closes the split
    // to it. Neither is a browser shortcut, and function keys stay with the browser.
    await entry(leftPane(page), "Client Alpha").focus();
    await page.keyboard.press("\\");
    await expect(rightPane(page).locator(":focus")).toHaveCount(1);
    await expect(page).toHaveURL(/active=right/);
    await page.keyboard.press("|");
    await expect(page).toHaveURL(`/browse/${root}/Archive`);
    // And opens it again from a listing.
    await page.locator('[data-entry-name="2025"]').focus();
    await page.keyboard.press("|");
    await expect(page.locator("[data-pane]")).toHaveCount(2);
  });

  test("opens a folder in the other pane from its menu", async ({ page }) => {
    const { root } = await seed(page);
    await page.goto(`/browse/${root}/Projects`);
    await page
      .locator('[data-entry-name="Client Beta"]')
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Open in other pane", exact: true })
      .click();
    await expect(
      rightPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    // The search params spell a space as a plus.
    await expect(page).toHaveURL(/right=.*Client\+Beta/);
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
  });

  test("uploads into the pane under the pointer, and New uploads into the active pane", async ({
    page,
  }) => {
    const { root, names } = await seed(page);
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["From the desktop."], "Dropped notes.txt", {
          type: "text/plain",
        }),
      );
      return transfer;
    });
    // Dropping on the inactive pane does not make it active, and the file goes there.
    await rightPane(page).dispatchEvent("dragover", { dataTransfer: files });
    await expect(
      page.getByRole("status").filter({ hasText: "Upload to “Archive”" }),
    ).toBeVisible();
    await rightPane(page).dispatchEvent("drop", { dataTransfer: files });
    await files.dispose();
    await expect(entry(rightPane(page), "Dropped notes.txt")).toBeVisible();
    await expect(page).toHaveURL(/active=left/);

    // New acts on the active pane: here the right one, once clicked.
    await rightPane(page)
      .getByRole("columnheader", { name: "Folders" })
      .click();
    await expect(page).toHaveURL(/active=right/);
    await whenCanCreate(page);
    await page.locator('input[type="file"]').setInputFiles({
      name: "From New.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Uploaded with New."),
    });
    await expect(entry(rightPane(page), "From New.txt")).toBeVisible();
    expect(await names(`${root}/Archive`)).toEqual(
      expect.arrayContaining(["Dropped notes.txt", "From New.txt"]),
    );
    expect(await names(`${root}/Projects`)).not.toContain("From New.txt");
  });

  test("the divider resizes, catches at the middle, resets and steps by keyboard, and a pane folds away and opens again", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    const divider = page.getByRole("separator", { name: "Resize panes" });
    const frame = await page.locator("[data-split-view]").boundingBox();
    const bar = await divider.boundingBox();
    if (!frame || !bar)
      throw new Error("The split view has no divider to drag.");
    const y = bar.y + bar.height / 2;
    const dragTo = async (x: number) => {
      const from = await divider.boundingBox();
      if (!from) throw new Error("The divider went away.");
      await page.mouse.move(from.x + from.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(x, y, { steps: 8 });
      await page.mouse.up();
    };

    await dragTo(frame.x + frame.width * 0.55);
    await expect(divider).toHaveAttribute("aria-valuenow", "55");
    await expect(page).toHaveURL(/ratio=55/);
    // Within a few pixels of the middle it catches there.
    await dragTo(frame.x + frame.width / 2 + 8);
    await expect(divider).toHaveAttribute("aria-valuenow", "50");

    await divider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(divider).toHaveAttribute("aria-valuenow", "52");
    await page.keyboard.press("End");
    const max = await divider.getAttribute("aria-valuemax");
    await expect(divider).toHaveAttribute("aria-valuenow", max ?? "");
    // Both panes keep a useful width.
    const left = await leftPane(page).boundingBox();
    const right = await rightPane(page).boundingBox();
    expect(left?.width ?? 0).toBeGreaterThanOrEqual(SplitRoom.minPaneWidth - 1);
    expect(right?.width ?? 0).toBeGreaterThanOrEqual(
      SplitRoom.minPaneWidth - 1,
    );
    await divider.dblclick();
    await expect(divider).toHaveAttribute("aria-valuenow", "50");

    // A pane folds away from its own menu, into a strip that opens it again anywhere.
    await rightPane(page).getByRole("button", { name: "Pane options" }).click();
    await page.getByRole("menuitem", { name: "Collapse pane" }).click();
    await expect(page).toHaveURL(/collapsed=right/);
    await expect(entry(rightPane(page), "2025")).toHaveCount(0);
    const strip = page.getByRole("button", { name: "Expand Archive" });
    const box = await strip.boundingBox();
    if (!box) throw new Error("The folded pane has no strip to press.");
    // Low on the strip, far from where an icon used to be: the whole strip is the button.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.8);
    // The folded pane kept its folder.
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect(page).not.toHaveURL(/collapsed=/);
    // The keyboard does the same.
    await leftPane(page).getByRole("button", { name: "Pane options" }).click();
    await page.getByRole("menuitem", { name: "Collapse pane" }).click();
    await expect(page).toHaveURL(/collapsed=left/);
    await page.getByRole("button", { name: "Expand Projects" }).focus();
    await page.keyboard.press("Enter");
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
    await expect(page).not.toHaveURL(/collapsed=/);
  });

  test("the divider holds at the left pane's learned width while dragged near, lets go after a rest, and still catches at the middle", async ({
    page,
  }) => {
    const key = "nimbus.learned-width.split";
    const learned = 440;
    const now = Date.now();
    // Three let-gos at 440 px, minutes ago.
    await page.addInitScript(
      ([key, value]) => {
        if (localStorage.getItem(key) === null)
          localStorage.setItem(key, value);
      },
      [
        key,
        JSON.stringify(
          [3, 2, 1].map((ago) => ({ width: learned, at: now - ago * 60_000 })),
        ),
      ] as const,
    );
    const widths = () =>
      page.evaluate((key) => {
        const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
        return Array.isArray(stored)
          ? stored.map((sample: { width: number }) => sample.width)
          : [];
      }, key);
    const { root } = await seed(page);
    await page.goto(splitHref(root));
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    const divider = page.getByRole("separator", { name: "Resize panes" });
    const frame = await page.locator("[data-split-view]").boundingBox();
    const bar = await divider.boundingBox();
    if (!frame || !bar)
      throw new Error("The split view has no divider to drag.");
    const y = bar.y + bar.height / 2;
    const usable = frame.width - 8;
    // Where the pointer asks for a left pane `width` px wide.
    const xFor = (width: number) => frame.x + (width * frame.width) / usable;
    const leftWidth = async () =>
      Math.round((await leftPane(page).boundingBox())?.width ?? 0);

    await page.mouse.move(bar.x + bar.width / 2, y);
    await page.mouse.down();
    // Moves out of the zone go in one step: a pause in it would let the snap go.
    await page.mouse.move(xFor(520), y);
    await expect.poll(leftWidth).toBe(520);
    await page.mouse.move(xFor(447), y, { steps: 4 });
    await expect.poll(leftWidth).toBe(learned);
    await page.mouse.move(xFor(500), y);
    await expect.poll(leftWidth).toBe(500);
    await page.mouse.move(xFor(434), y, { steps: 4 });
    await expect.poll(leftWidth).toBe(learned);
    // A rest lets go; the edge then follows the hand from the learned width.
    await page.waitForTimeout(450);
    await page.mouse.move(xFor(439), y);
    await expect.poll(leftWidth).toBe(learned + 5);
    await page.mouse.up();
    // The let-go is learned as the left pane's width the kept ratio gives.
    const kept = Number(await divider.getAttribute("aria-valuenow"));
    await expect
      .poll(widths)
      .toEqual([learned, learned, learned, Math.round((kept / 100) * usable)]);

    // Far from the learned width, the middle still catches.
    const from = await divider.boundingBox();
    if (!from) throw new Error("The divider went away.");
    await page.mouse.move(from.x + from.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(frame.x + frame.width / 2 + 8, y, { steps: 8 });
    await page.mouse.up();
    await expect(divider).toHaveAttribute("aria-valuenow", "50");

    // The keyboard never snaps, and is not learned from.
    const before = await widths();
    await divider.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(divider).toHaveAttribute("aria-valuenow", "48");
    expect(await widths()).toEqual(before);
  });

  test("a pane's menu draws its rows' icons, the toolbar Sort menu's where it has the same rows", async ({
    page,
  }) => {
    const { root } = await seed(page);
    // Each row's leading icon by its name, the selection's check aside.
    const icons = () =>
      page
        .getByRole("menu")
        .locator('[role="menuitemcheckbox"], [role="menuitem"]')
        .evaluateAll((rows) =>
          rows.map((row) => [
            row.querySelector('span[aria-hidden="true"]')?.textContent ?? "",
            row.querySelector("svg.lucide")?.getAttribute("class") ?? "",
          ]),
        );
    await page.goto(`/browse/${root}`);
    await page.getByRole("button", { name: "Sort files", exact: true }).click();
    const toolbar = await icons();
    await page.keyboard.press("Escape");
    await page.goto(splitHref(root));
    await rightPane(page).getByRole("button", { name: "Pane options" }).click();
    const pane = await icons();
    expect(pane.filter(([, icon]) => icon === "")).toEqual([]);
    // The pane's sort, order and grouping rows come first, as the toolbar's menu lists them.
    expect(toolbar.length).toBeGreaterThan(5);
    expect(pane.slice(0, toolbar.length)).toEqual(toolbar);
  });

  test("a pane whose folder is deleted says so, and the other pane goes on working", async ({
    page,
  }) => {
    const { rpc, root } = await seed(page);
    await page.goto(
      `/browse/${root}/Projects?right=${encodeURIComponent(`${root}/Archive/2025`)}&active=left&ratio=50`,
    );
    await expect(
      rightPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    await rpc.files.delete.mutate({ path: `${root}/Archive/2025` });
    await expect(
      rightPane(page).getByRole("alert").getByText("Folder not found"),
    ).toBeVisible();
    await entry(leftPane(page), "Client Alpha").click();
    await expect(
      leftPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    await rightPane(page).getByRole("button", { name: "Open parent" }).click();
    await expect(
      rightPane(page).getByText("This folder is empty"),
    ).toBeVisible();
    await expect(page).toHaveURL(
      new RegExp(`right=${encodeURIComponent(`${root}/Archive`)}&`),
    );
  });
});

test("opens side by side wherever two panes fit: a phone on its side and a small tablet", async ({
  page,
}) => {
  const { root } = await seed(page);
  for (const [width, height] of [
    [844, 390],
    [915, 412],
    [768, 1024],
    [1024, 768],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    const toggle = page.getByRole("button", { name: "Split view" });
    await expect(toggle, `${width}x${height}`).toBeVisible();
    await toggle.click();
    await expect(page.locator("[data-pane]"), `${width}x${height}`).toHaveCount(
      2,
    );
    await expect(entry(rightPane(page), "Client Alpha")).toBeVisible();
    // Once the sidebar, if it folds, has gone.
    for (const pane of [leftPane(page), rightPane(page)])
      await expect
        .poll(async () => (await pane.boundingBox())?.width ?? 0, {
          message: `${width}x${height}`,
        })
        .toBeGreaterThanOrEqual(SplitRoom.minPaneWidth);
    // The divider's grip shows on touch screens, which cannot point at it.
    expect(
      await page.getByRole("separator", { name: "Resize panes" }).isVisible(),
    ).toBe(true);
    // Nothing reaches past the window.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await toggle.click();
    await expect(page.locator("[data-pane]")).toHaveCount(0);
  }
});

/** A finger dragged sideways across the split's frame, through the browser's own touch input. */
async function swipeAcross(page: Page, distance: number) {
  const box = await page.locator("[data-split-view]").boundingBox();
  if (!box) throw new Error("The split view has no frame to swipe.");
  const cdp = await page.context().newCDPSession(page);
  const y = Math.round(box.y + box.height / 2);
  const from = Math.round(box.x + box.width / 2 - distance / 2);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: from, y }],
  });
  for (let step = 1; step <= 12; step++)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from + (distance * step) / 12, y }],
    });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
}

/**
 * A tap on the part of the pane out of view that shows at the window's edge: by the screen's
 * coordinates, as a finger does, since an element's own tap first scrolls all of it into view.
 */
async function tapEdge(page: Page, side: "left" | "right") {
  const width = page.viewportSize()?.width ?? 0;
  await page.touchscreen.tap(side === "right" ? width - 10 : 10, 400);
}

/** A screenshot's pixels, to compare two by colour rather than by their encoding. */
const pixels = (png: Buffer) => sharp(png).raw().toBuffer();

/**
 * How many of a screenshot's pixels differ from `before` by more than 2 of 255 in any channel:
 * past what the same page drawn on another layer may round differently.
 */
async function changed(before: Buffer, png: Buffer) {
  const after = await pixels(png);
  if (after.length !== before.length) return Number.POSITIVE_INFINITY;
  let count = 0;
  for (let i = 0; i < before.length; i++)
    if (Math.abs((before[i] ?? 0) - (after[i] ?? 0)) > 2) count++;
  return count;
}

/** Whether the pane's card is the one in the window. */
const inView = (pane: Locator) =>
  pane.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return box.left >= -1 && box.right <= window.innerWidth + 1;
  });

test.describe("split view on a phone", () => {
  test.skip(({ isMobile }) => !isMobile, "Wide screens show both panes.");

  test("opens from the folder's own Split in one motion, sets the other pane a step back, switches by a tap on it, a swipe and the keyboard", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    // On a phone the folder's card opens a split; the header's toggle is for wider windows.
    await expect(page.getByRole("button", { name: "Split view" })).toBeHidden();
    const frame = page.locator("[data-split-view]");
    // Where the frame scrolls in the moment after opening: nowhere, the person stays on their folder.
    const lean = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let most = 0;
          const start = performance.now();
          const look = () => {
            const element = document.querySelector("[data-split-view]");
            most = Math.max(most, element?.scrollLeft ?? 0);
            if (performance.now() - start < 1200) requestAnimationFrame(look);
            else resolve(most);
          };
          requestAnimationFrame(look);
        }),
    );
    await page.getByRole("button", { name: "Split", exact: true }).click();
    await expect(frame).toHaveAttribute("data-split-view", "swipe");
    expect(await lean).toBeLessThan(2);
    await expect.poll(() => inView(leftPane(page))).toBe(true);
    expect(await inView(rightPane(page))).toBe(false);

    // The pane out of view sits a step back, smaller and tinted, and a tap anywhere on it shows it.
    const scale = (pane: Locator) =>
      pane.evaluate(
        (element) => new DOMMatrix(getComputedStyle(element).transform).a,
      );
    await expect.poll(() => scale(rightPane(page))).toBeLessThan(0.95);
    expect(await scale(leftPane(page))).toBeCloseTo(1, 2);
    const showRight = rightPane(page).locator("[data-depth-show]");
    const showLeft = leftPane(page).locator("[data-depth-show]");
    await expect(showRight).toHaveJSProperty("inert", false);
    // The pane in view keeps its tap target out of reach: no press, no focus, nothing read out.
    await expect(showLeft).toHaveJSProperty("inert", true);
    // A tap on the part of it that shows, at the window's edge, as a finger does it.
    await tapEdge(page, "right");
    await expect.poll(() => inView(rightPane(page))).toBe(true);
    await expect(page).toHaveURL(/active=right/);
    await expect(showLeft).toHaveJSProperty("inert", false);
    await expect(showLeft).toHaveAccessibleName("Show Projects");
    await expect.poll(() => scale(leftPane(page))).toBeLessThan(0.95);

    await swipeAcross(page, 260);
    await expect(page).toHaveURL(/active=left/);
    await expect.poll(() => inView(leftPane(page))).toBe(true);
    // Swiping past the first pane hands nothing to the page: no Back, no sideways scroll.
    await swipeAcross(page, 260);
    await expect(page).toHaveURL(/active=left/);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);

    // From the keyboard, \\ goes to the other pane; one pane at a time, none folds away.
    await entry(leftPane(page), "Client Alpha").focus();
    await page.keyboard.press("\\");
    await expect(page).toHaveURL(/active=right/);
    await expect.poll(() => inView(rightPane(page))).toBe(true);
    await rightPane(page).getByRole("button", { name: "Pane options" }).click();
    await expect(
      page.getByRole("menuitemcheckbox", { name: "List" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Collapse pane" }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("the new pane comes in a step back, smaller and tinted, all the way, and nothing changes once it lands", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    // Each frame from the press: how far the incoming card has still to go, its scale and its tint.
    const frames = page.evaluate(
      () =>
        new Promise<{ x: number; scale: number; tint: number }[]>((resolve) => {
          const seen: { x: number; scale: number; tint: number }[] = [];
          const start = performance.now();
          const look = () => {
            const card = document.querySelector(
              '[data-split-view] > [data-pane="right"]',
            );
            const tint = card?.querySelector(":scope > [data-depth-tint]");
            if (card && tint) {
              const matrix = new DOMMatrix(getComputedStyle(card).transform);
              seen.push({
                x: matrix.e,
                scale: matrix.d,
                tint: Number(getComputedStyle(tint).opacity),
              });
            }
            if (performance.now() - start < 1200) requestAnimationFrame(look);
            else resolve(seen);
          };
          requestAnimationFrame(look);
        }),
    );
    await page.getByRole("button", { name: "Split", exact: true }).click();
    const seen = await frames;
    const moving = seen.slice(seen.findIndex((frame) => frame.x > 0.5));
    const landed = moving.findIndex((frame) => Math.abs(frame.x) < 0.5);
    // It moved over some frames, then came to rest.
    expect(landed).toBeGreaterThan(1);
    for (const frame of moving) {
      expect(frame.scale).toBeLessThan(0.95);
      expect(frame.tint).toBeGreaterThan(0.5);
    }
    // Once in place it holds still: the same place, scale and tint, also as the pane itself takes over.
    const rest = moving[landed];
    for (const frame of moving.slice(landed)) {
      expect(frame.x).toBeCloseTo(0, 0);
      expect(frame.scale).toBeCloseTo(rest?.scale ?? 0, 3);
      expect(frame.tint).toBeCloseTo(rest?.tint ?? 0, 3);
    }
  });

  test("Split moves at once, before the other folder has loaded, and the folder's card is laid out once, before it moves", async ({
    page,
  }) => {
    const { rpc, root } = await seed(page);
    const prefs = await rpc.prefs.get.query();
    // Cards, whose height follows the listing's width.
    await rpc.prefs.set.mutate({ ...prefs, view: "grid" });
    try {
      // The right pane last showed Archive, which this page has not listed: the split asks for it,
      // and the answer is slow to come.
      await page.addInitScript((right) => {
        localStorage.setItem(
          "nimbus.split-view",
          JSON.stringify({ right, ratio: 50 }),
        );
      }, `${root}/Archive`);
      await page.route(/\/api\/trpc\/.*files\.list/, async (route) => {
        if (decodeURIComponent(route.request().url()).includes("/Archive"))
          await new Promise((resolve) => setTimeout(resolve, 800));
        await route.continue();
      });
      await page.goto(`/browse/${root}/Projects`);
      await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
      // The split's code is in before the tap, as once the page has settled or its listing has
      // taken focus.
      await entry(page.locator("main"), "Client Alpha").focus();
      await expect
        .poll(() =>
          page.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .some((resource) => resource.name.includes("split-view")),
          ),
        )
        .toBe(true);
      await page.waitForTimeout(200);
      // Each frame from the tap: whether anything has moved, and the folder card's layout.
      const frames = page.evaluate(
        () =>
          new Promise<{ since: number; moved: boolean; layout: number[] }[]>(
            (resolve, reject) => {
              const card = document.querySelector<HTMLElement>(
                '[data-slot="folder-card"]',
              );
              const tile =
                card?.querySelector<HTMLElement>("[data-entry-name]");
              if (!card || !tile) return reject(new Error("No folder card"));
              const rest = card.getBoundingClientRect();
              const seen: {
                since: number;
                moved: boolean;
                layout: number[];
              }[] = [];
              let tapped: number | null = null;
              document.addEventListener(
                "pointerup",
                (event) => (tapped = event.timeStamp),
                { capture: true, once: true },
              );
              const look = () => {
                if (tapped !== null) {
                  const box = card.getBoundingClientRect();
                  const incoming = document
                    .querySelector('[data-split-view] > [data-pane="right"]')
                    ?.getBoundingClientRect();
                  seen.push({
                    since: performance.now() - tapped,
                    moved:
                      Math.abs(box.left - rest.left) > 0.5 ||
                      Math.abs(box.width - rest.width) > 0.5 ||
                      Math.abs(box.top - rest.top) > 0.5 ||
                      (incoming !== undefined &&
                        incoming.left < window.innerWidth),
                    layout: [
                      card.offsetWidth,
                      card.offsetHeight,
                      tile.offsetLeft,
                      tile.offsetTop,
                      tile.offsetWidth,
                      tile.offsetHeight,
                    ],
                  });
                }
                if (tapped === null || performance.now() - tapped < 1600)
                  requestAnimationFrame(look);
                else resolve(seen);
              };
              requestAnimationFrame(look);
            },
          ),
      );
      await page.getByRole("button", { name: "Split", exact: true }).tap();
      const seen = await frames;
      const first = seen.findIndex((frame) => frame.moved);
      expect(first).toBeGreaterThanOrEqual(0);
      // The card took its pane's layout before it moved, and keeps it through the motion, the
      // address changing, the other folder arriving and the new pane taking its stand-in's place.
      for (const frame of seen.slice(first))
        expect(frame.layout).toEqual(seen[first]?.layout);
      // The motion starts in the frames after the tap, not once the other folder has come, 800 ms
      // on; with room for a slow machine's first frame.
      expect(seen[first]?.since).toBeLessThan(300);
      await expect(entry(rightPane(page), "2025")).toBeVisible();
      await expect(page).toHaveURL(/right=/);
    } finally {
      await rpc.prefs.set.mutate(prefs);
    }
  });

  test("a finger on Split prepares the split out of sight: its tap moves in the next frame, and a press that slides off leaves nothing", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(`/browse/${root}/Projects`);
    await expect(entry(page.locator("main"), "Client Alpha")).toBeVisible();
    // The split's code comes in once the page has settled.
    await expect
      .poll(() =>
        page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .some((resource) => resource.name.includes("split-view")),
        ),
      )
      .toBe(true);
    await page.waitForTimeout(200);
    const box = await page
      .getByRole("button", { name: "Split", exact: true })
      .boundingBox();
    if (!box) throw new Error("No Split button");
    const at = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    };
    const cdp = await page.context().newCDPSession(page);
    const touch = (
      type: "touchStart" | "touchMove" | "touchEnd",
      point?: { x: number; y: number },
    ) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: point ? [point] : [],
      });
    const remembered = () =>
      page.evaluate(() => localStorage.getItem("nimbus.split-view"));
    const before = {
      shot: await pixels(await page.screenshot()),
      url: page.url(),
      remembered: await remembered(),
    };

    // A press that slides off the button: the page shows nothing of the split it prepared, then
    // or after, and keeps no trace of it.
    await touch("touchStart", at);
    await page.waitForTimeout(250);
    expect(await changed(before.shot, await page.screenshot())).toBe(0);
    for (let step = 1; step <= 6; step++)
      await touch("touchMove", { x: at.x - step * 12, y: at.y });
    await touch("touchEnd");
    await page.waitForTimeout(300);
    expect(await changed(before.shot, await page.screenshot())).toBe(0);
    expect(page.url()).toBe(before.url);
    expect(await remembered()).toBe(before.remembered);
    await expect(page.locator("[data-split-press-cover]")).toHaveCount(0);
    await expect(page.locator("[data-split-view], [data-pane]")).toHaveCount(0);

    // A tap, its finger up 90 ms after it went down: the split's entrance is under way in the
    // first frame after the click, as the press had the split laid out already.
    const sinceClick = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let clicked: number | null = null;
          window.addEventListener(
            "click",
            () => {
              clicked ??= performance.now();
            },
            { capture: true },
          );
          const look = () => {
            const frame = document.querySelector("[data-split-view]");
            if (clicked !== null && frame?.hasAttribute("data-entering"))
              resolve(performance.now() - clicked);
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }),
    );
    const down = touch("touchStart", at);
    await page.waitForTimeout(90);
    await Promise.all([down, touch("touchEnd")]);
    // Within the frame after the click, where opening the split from the click alone takes the
    // whole split's rendering first: about 14 ms against 30 to 45 ms here, 90 ms at half speed.
    expect(await sinceClick).toBeLessThan(25);
    await expect(page).toHaveURL(/right=/);
    await expect(rightPane(page)).toBeVisible();
  });

  test("Close split keeps the folder in view, however often the split opens and closes", async ({
    page,
  }) => {
    const { root } = await seed(page);
    await page.goto(splitHref(root));
    await expect.poll(() => inView(leftPane(page))).toBe(true);
    const frame = page.locator("[data-split-view]");
    // Over to the right pane's folder, Archive, and close: Archive stays.
    await swipeAcross(page, -260);
    await expect(page).toHaveURL(/active=right/);
    await rightPane(page).getByRole("button", { name: "Close split" }).click();
    await expect(frame).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/browse/${root}/Archive$`));
    // Split and close again, as often as one likes: Archive each time, never Projects.
    for (let round = 0; round < 2; round++) {
      await page.getByRole("button", { name: "Split", exact: true }).click();
      await expect(frame).toHaveAttribute("data-split-view", "swipe");
      await expect.poll(() => inView(leftPane(page))).toBe(true);
      await leftPane(page).getByRole("button", { name: "Close split" }).click();
      await expect(frame).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/browse/${root}/Archive$`));
    }
  });

  test("a long folder in a pane keeps its rows on screen as the pane scrolls", async ({
    page,
  }) => {
    const { rpc, root } = await seed(page);
    // More entries than a listing renders whole, so the pane windows its rows.
    for (let index = 0; index < 320; index++)
      await rpc.files.createFolder.mutate({
        path: `${root}/Projects`,
        name: `Long ${String(index).padStart(3, "0")}`,
      });
    await page.goto(splitHref(root));
    const list = leftPane(page).locator('[data-slot="folder-list"]');
    await expect(entry(leftPane(page), "Client Alpha")).toBeVisible();
    await list.evaluate((element) =>
      element.scrollTo({ top: element.scrollHeight }),
    );
    await expect(entry(leftPane(page), "Long 319")).toBeInViewport();
    await list.evaluate((element) =>
      element.scrollTo({ top: element.scrollHeight / 2 }),
    );
    // The listing renders the rows for where it scrolled to on its next frame.
    const shown = () =>
      leftPane(page)
        .locator("[data-entry-row]")
        .evaluateAll(
          (rows) =>
            rows.filter((row) => {
              const box = row.getBoundingClientRect();
              return box.bottom > 0 && box.top < window.innerHeight;
            }).length,
        );
    await expect.poll(shown).toBeGreaterThan(4);
  });

  test("a split link shows both folders, and moves a selection straight to the other one", async ({
    page,
  }) => {
    const { root, names } = await seed(page);
    await page.goto(splitHref(root, "right"));
    // The link's active pane shows first; the other is a tap on its edge away.
    await expect(entry(rightPane(page), "2025")).toBeVisible();
    await expect.poll(() => inView(rightPane(page))).toBe(true);
    await tapEdge(page, "left");
    await expect.poll(() => inView(leftPane(page))).toBe(true);
    const row = entry(leftPane(page), "Client Beta");
    await expect(row).toHaveAttribute("draggable", "false");
    const press = {
      clientX: 100,
      clientY: 100,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    };
    await row.dispatchEvent("pointerdown", press);
    await page.waitForTimeout(600);
    await row.dispatchEvent("pointerup", press);
    await row.dispatchEvent("click", press);
    const bar = leftPane(page).getByRole("toolbar", { name: "Selected items" });
    await expect(bar).toContainText("1");
    // The bar keeps to Move to the other pane and Copy; the rest is in its menu, Select all too.
    await expect(bar.getByRole("button", { name: "Download" })).toHaveCount(0);
    await bar.getByRole("button", { name: "More actions" }).click();
    for (const name of ["Select all", "Download", "Move to trash"])
      await expect(page.getByRole("menuitem", { name })).toBeVisible();
    await page.keyboard.press("Escape");
    await bar.getByRole("button", { name: "Move to Archive" }).click();
    await expect(row).toHaveCount(0);
    expect(await names(`${root}/Archive`)).toContain("Client Beta");
    // The report shows where it went, and what arrived is marked there.
    await page.getByRole("button", { name: "Show", exact: true }).click();
    await expect.poll(() => inView(rightPane(page))).toBe(true);
    await expect(entry(rightPane(page), "Client Beta")).toBeVisible();
  });
});
