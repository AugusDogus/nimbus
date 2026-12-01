import { randomUUID } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { client, port, test } from "./helpers";

async function dataRoot() {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(os.tmpdir(), `nimbus-e2e-${port}.json`), "utf8"),
  );
  return z
    .object({ dataRoot: z.string().startsWith(os.tmpdir()) })
    .parse(manifest).dataRoot;
}

/** A made-up font of box glyphs for ASCII, named "Sample Sans". */
const sampleFont = path.join(import.meta.dirname, "fixtures/sample-sans.ttf");

/** How many ranges the code view paints in the named highlight. */
const painted = (page: Page, name: string) =>
  page.evaluate((name) => CSS.highlights.get(name)?.size ?? 0, name);

test("previews text by content, copies, DOS text, patches and fonts in the explorer", async ({
  page,
  context,
}) => {
  const folder = `file-types-${randomUUID()}`;
  await (await client(context)).files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(
    path.join(directory, "a-app.js.map"),
    JSON.stringify({ version: 3, sources: ["app.ts"], mappings: "AAAA" }),
  );
  await writeFile(path.join(directory, "b-README"), "Notes for Sam\n");
  await writeFile(path.join(directory, "c-blob"), new Uint8Array([1, 0, 2]));
  await writeFile(
    path.join(directory, "d-config.json.bak-20261112"),
    '{"enabled":true}',
  );
  // ╔══╗ / ║hi║ / ╚══╝ in code page 437.
  await writeFile(
    path.join(directory, "e-release.nfo"),
    new Uint8Array([
      0xc9, 0xcd, 0xcd, 0xbb, 0x0a, 0xba, 0x68, 0x69, 0xba, 0x0a, 0xc8, 0xcd,
      0xcd, 0xbc, 0x0a,
    ]),
  );
  await writeFile(
    path.join(directory, "f-fix.patch"),
    "--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n",
  );
  await copyFile(sampleFont, path.join(directory, "g-Sample Sans.ttf"));

  await page.goto(`/browse/${folder}`);
  await page
    .locator('[data-entry-name="a-app.js.map"]')
    .filter({ visible: true })
    .click();
  const next = async (name: string | RegExp) => {
    await page.getByRole("button", { name: "Next file" }).click();
    return page.getByRole("dialog", { name, exact: true });
  };

  // A one-line source map is laid out one value per line.
  let preview = page.getByRole("dialog", { name: "a-app.js.map" });
  await expect(preview.locator("pre")).toContainText('"version": 3,\n');
  preview = await next("b-README");
  await expect(preview.locator("pre")).toHaveText("Notes for Sam\n");
  await expect(preview.getByRole("button", { name: "Edit" })).toBeVisible();
  // Not text: shown as bytes.
  preview = await next("c-blob");
  await expect(preview.getByText("Binary data")).toBeVisible();
  await expect(preview.getByLabel("Hex view")).toContainText("01 00 02");
  // The title breaks a long name before its last extension.
  preview = await next(/^d-config\.json\. ?bak-20261112$/);
  await expect(preview.locator("pre")).toHaveText('{\n  "enabled": true\n}');
  preview = await next("e-release.nfo");
  await expect(preview.locator("pre")).toHaveText("╔══╗\n║hi║\n╚══╝\n");
  preview = await next("f-fix.patch");
  await expect(preview.locator("pre")).toContainText("+new");
  await expect.poll(() => painted(page, "nimbus-code-deleted")).toBe(1);

  preview = await next("g-Sample Sans.ttf");
  await expect(preview.getByText("Sample Sans", { exact: true })).toBeVisible();
  const sample = preview
    .getByText("The quick brown fox jumps over the lazy dog.")
    .first();
  await expect(sample).toBeVisible();
  // Drawn in the file's font, under a family nothing else on the page uses.
  const family = await sample.evaluate(
    (element) => getComputedStyle(element).fontFamily,
  );
  expect(family).toMatch(/^"?nimbus-font-preview-/);
  expect(
    await page.evaluate(
      (family) => document.fonts.check(`16px ${family}`),
      family,
    ),
  ).toBe(true);
  // Only the characters the font draws: ASCII, no accents.
  await expect(preview.getByText(/A B C/)).toBeVisible();
  await expect(preview.getByText(/é/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  // The font leaves with its preview.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          [...document.fonts].filter((face) =>
            face.family.includes("nimbus-font-preview-"),
          ).length,
      ),
    )
    .toBe(0);
});

test("public links preview text by content and fonts, and keep preview-only links preview-only", async ({
  context,
  browser,
}) => {
  const folder = `file-type-links-${randomUUID()}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(path.join(directory, "README"), "Notes for Alex\n");
  await writeFile(path.join(directory, "blob"), new Uint8Array([1, 0, 2]));
  await copyFile(sampleFont, path.join(directory, "Sample Sans.ttf"));
  const readme = await rpc.shares.create.mutate({
    path: `${folder}/README`,
    expiresAt: null,
    mode: "view",
    password: "readme-pass-42",
  });
  const blob = await rpc.shares.create.mutate({
    path: `${folder}/blob`,
    expiresAt: null,
    mode: "view",
  });
  const font = await rpc.shares.create.mutate({
    path: `${folder}/Sample Sans.ttf`,
    expiresAt: null,
  });
  const visitor = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await visitor.newPage();
    await page.goto(`/s/${readme.token}`);
    await page.getByLabel("Password", { exact: true }).fill("readme-pass-42");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.locator("pre")).toHaveText("Notes for Alex\n");

    // Not text, so a preview-only link sends none of its bytes, not even for a hex view.
    await page.goto(`/s/${blob.token}`);
    await expect(page.getByText("Binary data")).toBeVisible();
    await expect(page.getByLabel("Hex view")).toHaveCount(0);
    const bytes = await visitor.request.get(
      `/api/share/${blob.token}?preview=1`,
    );
    expect(bytes.status()).toBe(403);

    await page.goto(`/s/${font.token}`);
    await expect(page.getByText("Sample Sans", { exact: true })).toBeVisible();
    await expect(
      page.getByText("The quick brown fox jumps over the lazy dog.").first(),
    ).toBeVisible();
    // Served as a font, never as markup the browser would render.
    const served = await visitor.request.get(
      `/api/share/${font.token}?preview=1`,
    );
    expect(served.headers()["content-type"]).toBe("font/ttf");
    expect(served.headers()["content-security-policy"]).toContain("sandbox");
  } finally {
    await visitor.close();
  }
});
