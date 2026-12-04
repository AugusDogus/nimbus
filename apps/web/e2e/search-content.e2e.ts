import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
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

/** A Word document whose only paragraph says `text`. */
const docx = (text: string) =>
  zipSync({
    "word/document.xml": strToU8(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    ),
  });

test("finds files by their words below the name matches, each with the line that matched", async ({
  page,
  context,
}) => {
  // Letters only, so the word is one word to the index wherever it stands.
  const word = `quill${randomUUID()
    .replace(/[^a-f]/g, "")
    .slice(0, 8)}`;
  // The folder's name has no part of the word, so its files are found by their words alone.
  const folder = `words-${randomUUID().slice(0, 8)}`;
  const rpc = await client(context);
  await rpc.files.createFolder.mutate({ name: folder });
  const directory = path.join(await dataRoot(), folder);
  await writeFile(
    path.join(directory, "Proposal.docx"),
    docx(`Budget justification: materials for the ${word} workshop.`),
  );
  await writeFile(
    path.join(directory, "Notes.md"),
    `# Notes\n\nOrder more ${word} paper before Friday.`,
  );
  // Found by its name and by its words: listed once, among the names, which hold nothing else.
  await writeFile(
    path.join(directory, `${word} plan.txt`),
    `The ${word} plan.`,
  );

  const inside = page.getByRole("columnheader", { name: "Inside files" });
  // The indexer reads new files a moment after the watcher reports them.
  await expect(async () => {
    await page.goto(`/search?q=${word}`);
    await expect(inside).toBeVisible({ timeout: 3_000 });
    await expect(
      page.locator(`[data-entry-path="${folder}/Notes.md"]`),
    ).toBeVisible({ timeout: 3_000 });
  }).toPass();
  await expect(page.getByRole("columnheader", { name: "Names" })).toBeVisible();

  const proposal = page
    .locator(`[data-entry-path="${folder}/Proposal.docx"]`)
    .filter({ visible: true });
  await expect(proposal).toContainText(
    `Budget justification: materials for the ${word} workshop.`,
  );
  await expect(proposal.locator("mark")).toHaveText(word);
  await expect(
    page
      .locator(`[data-entry-path="${folder}/${word} plan.txt"]`)
      .filter({ visible: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("status").filter({ hasText: "matches" }),
  ).toHaveText("3 matches.");

  // A rename moves the file's words with it.
  await rpc.files.rename.mutate({
    path: `${folder}/Proposal.docx`,
    newName: "Grant proposal.docx",
  });
  await expect(async () => {
    await page.goto(`/search?q=${word}`);
    await expect(
      page
        .locator(`[data-entry-path="${folder}/Grant proposal.docx"]`)
        .filter({ visible: true })
        .locator("mark"),
    ).toHaveText(word, { timeout: 3_000 });
  }).toPass();
});

test("says no files match when neither names nor words do", async ({
  page,
}) => {
  const word = `absent${randomUUID()
    .replace(/[^a-f]/g, "")
    .slice(0, 8)}`;
  await page.goto(`/search?q=${word}`);
  await expect(page.getByText("No matching files")).toBeVisible();
  await expect(page.getByText("Try other words.")).toBeVisible();
});
