import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { client, test } from "./helpers";
import { dataRoot } from "./pdf-files";

// A name too long for its line gives way in the middle, keeping its start, its last characters
// and its extension; one that fits shows whole. The whole name stays the text that is read.

const long =
  "Q4-board-deck-final-for-the-quarterly-planning-review-with-every-appendix-and-the-signed-copies-v4-notes.pdf";
const similar = long.replace("-v4-notes.pdf", "-v5-legal.pdf");
const folder =
  "Quarterly planning materials with every appendix and the signed copies for the review";
const short = "Budget.xlsx";
const rightToLeft = "דוח רבעוני עם כל הנספחים והעותקים החתומים לסקירה.pdf";

/** A fresh top folder holding the names above. */
async function names() {
  const top = `names-${randomUUID().slice(0, 8)}`;
  const root = path.join(await dataRoot(), top);
  await mkdir(path.join(root, folder), { recursive: true });
  for (const name of [long, similar, short])
    await writeFile(path.join(root, name), "x");
  return top;
}

const row = (page: Page, name: string) =>
  page.locator(`[data-entry-name="${name}"]`).filter({ visible: true });

/**
 * What the name shows: its head and tail as drawn and whether each is cut short, and the space
 * between the end of the head's shown line, its ellipsis included, and the tail.
 */
const shown = (name: Locator) =>
  name.evaluate((element) => {
    // The shown name draws its tail first, then its head with the places it can break.
    const [tail, head] = element.querySelectorAll(
      ":scope > [aria-hidden] > span",
    );
    if (!tail) throw new Error("The name draws no tail.");
    const text = (part: Element | undefined) =>
      part
        ? (
            part.getAttribute("data-text") ??
            Array.from(part.children, (piece) =>
              piece.getAttribute("data-text"),
            ).join("")
          )
            .replace(/[\u00AD\u200B\u2060]/gu, "")
            .replace(/\u00A0/gu, " ")
        : "";
    const tailBox = tail.getBoundingClientRect();
    const boxes = head ? Array.from(head.getClientRects()) : [];
    // Only the first line shows; the rest of the head wraps below it.
    const line = boxes.filter(
      (box) => box.width > 0 && box.top < tailBox.bottom - 1,
    );
    const rtl = getComputedStyle(element).direction === "rtl";
    return {
      head: {
        text: text(head),
        width: line.reduce((sum, box) => sum + box.width, 0),
        cut: new Set(boxes.map((box) => Math.round(box.top))).size > 1,
      },
      tail: { text: text(tail), cut: tail.scrollWidth > tail.clientWidth },
      gap: line.length
        ? rtl
          ? Math.min(...line.map((box) => box.left)) - tailBox.right
          : tailBox.left - Math.max(...line.map((box) => box.right))
        : null,
    };
  });

test("a long name shows its start and end with an ellipsis between, and a short one shows whole", async ({
  page,
}) => {
  const rpc = await client(page.context());
  await rpc.prefs.set.mutate({
    ...(await rpc.prefs.get.query()),
    view: "list",
  });
  const top = await names();
  await page.goto(`/browse/${top}`);

  const longName = row(page, long).locator("[data-file-name]");
  await expect(longName).toBeVisible();
  const { head, tail } = await shown(longName);
  expect(head).toMatchObject({ text: long.slice(0, -12), cut: true });
  expect(head.width).toBeGreaterThan(20);
  expect(tail).toEqual({ text: "v4-notes.pdf", cut: false });
  // Names alike but for their end stay told apart.
  expect(
    (await shown(row(page, similar).locator("[data-file-name]"))).tail,
  ).toEqual({ text: "v5-legal.pdf", cut: false });
  // A folder has no extension: its last characters stay.
  expect(
    (await shown(row(page, folder).locator("[data-file-name]"))).tail,
  ).toEqual({ text: "r the review", cut: false });
  // A name that fits is never cut.
  const whole = await shown(row(page, short).locator("[data-file-name]"));
  expect([whole.head.cut, whole.tail.cut]).toEqual([false, false]);

  // The whole name is the text that is read: by assistive technology, as a row's text, and by
  // find in page.
  await expect(row(page, long)).toHaveAccessibleName(long);
  expect(
    await longName.evaluate((element) =>
      element instanceof HTMLElement ? element.innerText : null,
    ),
  ).toBe(long);
  expect(
    await page.evaluate(
      // Chromium's find in page, which the DOM types leave out.
      (text) => {
        const find: unknown = Reflect.get(window, "find");
        return typeof find === "function" && find.call(window, text) === true;
      },
      long.slice(10, 120),
    ),
  ).toBe(true);
});

const widths = [320, 390, 600, 900, 1280];

/**
 * Resizes the page to each of `widths` and checks that every name in `names` cut with part of its
 * head showing has its tail right after the ellipsis. Returns how many were checked.
 */
async function tailsFollowEllipses(page: Page, names: Locator) {
  const height = page.viewportSize()?.height ?? 800;
  let checked = 0;
  for (const width of widths) {
    await page.setViewportSize({ width, height });
    // Layout can still be settling at the new width, as a drawer closes.
    await expect(async () => {
      const gaps = [];
      for (const name of await names.all()) {
        const { head, gap } = await shown(name);
        if (head.cut && gap !== null) gaps.push(Math.abs(gap));
      }
      expect(gaps.every((gap) => gap < 1)).toBe(true);
      checked += gaps.length;
    }).toPass();
  }
  await page.setViewportSize({ width: widths[0] ?? 320, height });
  return checked;
}

test("a cut name's tail follows its ellipsis at every width, in rows, the preview and Trash", async ({
  page,
}) => {
  const rpc = await client(page.context());
  await rpc.prefs.set.mutate({
    ...(await rpc.prefs.get.query()),
    view: "list",
  });
  const top = await names();
  // A name read right to left: its head on the right, its tail on the left.
  await writeFile(path.join(await dataRoot(), top, rightToLeft), "x");
  await page.goto(`/browse/${top}`);
  const rows = page
    .locator("[data-entry-name]")
    .filter({ visible: true })
    .locator("[data-file-name]");
  await expect(rows).toHaveCount(5);
  expect(await tailsFollowEllipses(page, rows)).toBeGreaterThan(widths.length);
  await expect(row(page, rightToLeft).locator("[data-file-name]")).toHaveCSS(
    "direction",
    "rtl",
  );

  await row(page, long).click();
  const title = page
    .getByRole("dialog", { name: long, exact: true })
    .locator("[data-file-name]")
    .filter({ visible: true });
  await expect(title.first()).toBeVisible();
  expect(await tailsFollowEllipses(page, title)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");

  for (const name of [long, folder])
    await rpc.files.delete.mutate({ path: `${top}/${name}` });
  await page.goto("/trash");
  const trashed = page
    .locator("[data-trash-item]")
    .filter({ hasText: `Files / ${top}` })
    .locator("[data-file-name]");
  await expect(trashed).toHaveCount(2);
  expect(await tailsFollowEllipses(page, trashed)).toBeGreaterThan(0);
});
