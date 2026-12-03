import { readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "@playwright/test";
import { z } from "zod";
import { client, createFolder, newestFirst, port, test } from "./helpers";
import { FileListing } from "@nimbus/api/file-listing";

// A folder in the drive root named like a page, "trash" or "shared", is one name the whole
// server shares, so the test runs alone and removes it afterwards.
test.use({ runsAlone: true });

test("external disk changes appear live and reserved folder names remain browsable", async ({
  page,
  context,
  isMobile,
}) => {
  const parent = isMobile ? "trash" : "shared";
  const rpc = await client(context);
  // The folder, in the drive root other tests fill too, is listed first.
  await newestFirst(context);
  const subscription = page.waitForResponse(
    (response) => response.url().includes("files.onChange"),
    { timeout: 15_000 },
  );
  await page.goto("/");
  await subscription;
  await createFolder(page, parent, isMobile);
  try {
    await page.getByRole("link", { name: parent, exact: true }).click();
    await expect(page).toHaveURL(`/browse/${parent}`);
    await expect(
      page.getByRole("heading", { name: "This folder is empty" }),
    ).toBeVisible();
    await createFolder(page, "live", isMobile);
    await page.getByRole("link", { name: "live", exact: true }).click();
    await expect(page).toHaveURL(`/browse/${parent}/live`);
    await expect(
      page.getByRole("heading", { name: "This folder is empty" }),
    ).toBeVisible();
    const manifest: unknown = JSON.parse(
      await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
    );
    const { dataRoot } = z
      .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
      .parse(manifest);
    const directory = path.join(dataRoot, parent, "live");
    const source = path.join(directory, "external.txt");
    const destination = path.join(directory, "external-renamed.txt");
    await writeFile(source, "Created outside Nimbus");
    await expect(
      page
        .locator('[data-entry-name="external.txt"]')
        .filter({ visible: true }),
    ).toBeVisible();
    await rename(source, destination);
    await expect(page.locator('[data-entry-name="external.txt"]')).toHaveCount(
      0,
    );
    await expect(
      page
        .locator('[data-entry-name="external-renamed.txt"]')
        .filter({ visible: true }),
    ).toBeVisible();
    await rm(destination);
    await expect(
      page.locator('[data-entry-name="external-renamed.txt"]'),
    ).toHaveCount(0);
    expect(
      FileListing.entries(
        await rpc.files.list.query({ path: `${parent}/live` }),
      ).map((entry) => entry.name),
    ).toEqual([]);
  } finally {
    // Frees the name for the test's next run.
    await rpc.files.delete.mutate({ path: parent });
  }
});
