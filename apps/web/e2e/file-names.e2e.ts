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

/** What the name shows: its two parts' text, and whether each is cut short. */
const shown = (name: Locator) =>
  name.evaluate((element) =>
    Array.from(
      element.querySelectorAll(":scope > [aria-hidden] > span"),
      (part) => ({
        // An unmarked part draws its text itself; a marked one, in pieces.
        text:
          part.getAttribute("data-text") ??
          Array.from(part.children, (piece) =>
            piece.getAttribute("data-text"),
          ).join(""),
        width: part.clientWidth,
        cut: part.scrollWidth > part.clientWidth,
      }),
    ),
  );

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
  const [head, tail] = await shown(longName);
  expect(head).toMatchObject({ text: long.slice(0, -12), cut: true });
  expect(head?.width).toBeGreaterThan(20);
  expect(tail).toEqual(
    expect.objectContaining({ text: "v4-notes.pdf", cut: false }),
  );
  // Names alike but for their end stay told apart.
  expect(
    (await shown(row(page, similar).locator("[data-file-name]")))[1],
  ).toEqual(expect.objectContaining({ text: "v5-legal.pdf", cut: false }));
  // A folder has no extension: its last characters stay.
  expect(
    (await shown(row(page, folder).locator("[data-file-name]")))[1],
  ).toEqual(expect.objectContaining({ text: "r the review", cut: false }));
  // A name that fits is never cut.
  for (const part of await shown(row(page, short).locator("[data-file-name]")))
    expect(part.cut).toBe(false);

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
