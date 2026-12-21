import {
  expect,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { client } from "./helpers";
import { dataRoot } from "./pdf-files";

/** Book reader steps the EPUB and Kindle specs share. */

/** A folder of the test's own holding `books`, by file name. */
export async function shelf(
  context: BrowserContext,
  books: Record<string, Uint8Array>,
) {
  const folder = `books-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  for (const [name, bytes] of Object.entries(books))
    await writeFile(path.join(directory, name), bytes);
  return { folder, rpc };
}

export async function open(page: Page, folder: string, name: string) {
  await page.goto(`/browse/${folder}`);
  await page
    .locator(`[data-entry-name="${name}"]`)
    .filter({ visible: true })
    .click();
  return page.getByRole("dialog", { name, exact: true });
}

/**
 * The book's page frame showing `text`, once the reader has drawn it. Its text is read from the
 * page that holds it: the frame itself runs no scripts.
 */
export async function bookFrame(page: Page, text: string): Promise<Frame> {
  let found: Frame | undefined;
  await expect
    .poll(async () => {
      for (const frame of page.frames()) {
        if (!frame.url().startsWith("blob:")) continue;
        const element = await frame.frameElement().catch(() => null);
        const shown = await element
          ?.evaluate((node) =>
            node instanceof HTMLIFrameElement
              ? (node.contentDocument?.body?.textContent ?? "")
              : "",
          )
          .catch(() => "");
        if (shown?.includes(text)) {
          found = frame;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  if (!found) throw new Error(`No page of the book shows "${text}".`);
  return found;
}

export const position = (page: Page) =>
  page.getByRole("slider", { name: "Position in the book" });

/** A browser with no cookies, as a visitor following a public link. */
export const visitorOf = (browser: Browser) =>
  browser.newContext({ storageState: { cookies: [], origins: [] } });
