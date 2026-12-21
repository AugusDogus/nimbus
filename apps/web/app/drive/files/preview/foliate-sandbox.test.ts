import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

/**
 * The patch on Foliate (patches/foliate-js@1.0.1.patch) keeps a book's own scripts from ever
 * running: every frame it makes for a book is sandboxed without `allow-scripts`. An upgrade
 * that drops the patch fails here before any book is shown with scripts enabled.
 */
test("Foliate's book frames are sandboxed without scripts", async () => {
  for (const module of ["paginator.js", "fixed-layout.js"]) {
    const source = await readFile(
      new URL(import.meta.resolve(`foliate-js/${module}`)),
      "utf8",
    );
    const sandboxes = [
      ...source.matchAll(/setAttribute\('sandbox', '([^']*)'\)/g),
    ];
    expect(sandboxes.map((match) => match[1])).toEqual(["allow-same-origin"]);
    expect(source).not.toContain("allow-scripts'");
  }
});

/**
 * Foliate's Kindle books (mobi.js) make their pages, style sheets and SVGs into addresses
 * themselves, without the EPUB loader's hook, so the patch offers each one to the book's
 * `transformTarget` first, where the reader cleans it. An upgrade that drops that fails here.
 */
test("Foliate's Kindle books offer every page and text resource for cleaning", async () => {
  const source = await readFile(
    new URL(import.meta.resolve("foliate-js/mobi.js")),
    "utf8",
  );
  // MOBI 6 sections, KF8 sections and KF8 flows and embedded resources.
  expect(source.match(/transform\(this\.transformTarget,/g)).toHaveLength(3);
  expect(source).not.toMatch(/new Blob\(\[this\.serializer/);
  expect(source).not.toMatch(/\{ type: this\.#type \}/);
});
