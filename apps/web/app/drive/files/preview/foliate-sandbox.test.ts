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

/**
 * The patch bounds what a Kindle book decodes (foliate-mobi.test.ts tries hostile books): a
 * budget for text records, fonts and the whole book, counts checked against their records,
 * loops that advance, and no copy of the text made once per record, section or fragment. Each
 * hunk leaves a mark here, and the upstream code it replaced must be gone. So do the patch's
 * stops: closing the book, KF8 resources that name themselves or nest too deeply, and a book
 * with any rendition encrypted.
 */
test("Foliate's Kindle books decode within a budget, through loops that end", async () => {
  const source = await readFile(
    new URL(import.meta.resolve("foliate-js/mobi.js")),
    "utf8",
  );
  for (const mark of [
    "export class DecodeLimitError",
    "decompressPalmDOC(array, budget.recordBytes)",
    "await huffcdic(mobi, this.loadRecord.bind(this), budget)",
    "throw damaged('a HUFF code reads no bits')",
    "throw damaged('a HUFF dictionary entry holds itself')",
    "throw damaged('its HUFF tables lie past their record')",
    "throw damaged('its HUFF dictionary has too many entries')",
    "throw new DecodeLimitError('A text record holds too many HUFF symbols.')",
    "if (result.length) chunks.push(result)",
    "this.budget.charge(text.length, this.budget.recordBytes",
    "font = await unzlib(array, budget.resourceBytes)",
    "throw damaged('its record list runs past the file')",
    "throw damaged('its EXTH header claims too many records')",
    "throw damaged('its TAGX table lies past its record')",
    "throw damaged('an index has too many strings')",
    "throw damaged('an index lists more entries than its record holds')",
    "throw damaged('an index entry has too many values')",
    "throw damaged('an index has too many tags to read')",
    "new Uint8Array(tagxBuffer, 12 + i * 4, 4)",
    "const { value, length } = readVarLen(array, pos)",
    "filter(x => !placed.has(x))",
    "throw damaged('its FDST record lists more flows than it holds')",
    "throw damaged('a page is made of too many fragments')",
    "return this.#sectionOfFragment.get(fid) ?? -1",
    "sliceChunks(this.#rawHead, this.#rawHeadLength, start, end)",
    "str.slice(offset, offset + SELECTOR_WINDOW)",
    "const index = sectionEndingPast(this.#sections, number)",
    "this.#fileposList = [...new Set(getFileposList(str))]",
    "const mbpPagebreakRegex = /<\\s*(?:mbp:)?pagebreak[^<>]*>/gi",
    "const str = latin1(array)",
    "throw new TextTooLargeError(this.mobi.budget.textBytes)",
    ".map((x, i, a) => array.subarray(x, a[i + 1]))",
    "this.budget = new Budget(limits, signal)",
    "this.#signal?.throwIfAborted()",
    "this.budget?.check()",
    "this.mobi.budget.check()",
    "this.mobi.budget.close()",
    "if (chain.includes(str)) throw damaged(",
    "if (chain.length >= MAX_RESOURCE_DEPTH)",
    "match => this.loadResource(match, chain)",
    "export class ProtectedBookError",
    "if (palmdoc.encryption) throw new ProtectedBookError(",
    "if (e instanceof ProtectedBookError) throw e",
  ])
    expect(source).toContain(mark);
  // Every resource and section checks the book is still open, after its last wait and before
  // it makes an address, which closing the book revokes.
  expect(
    source.match(
      /this\.mobi\.budget\.check\(\)\n\s+if \(this\.#(?:resourceCache|cache)\.has\((?:index|section|str)\)\)/g,
    ),
  ).toHaveLength(4);
  for (const upstream of [
    "output = concatTypedArray(output, result)",
    "return arr.concat(",
    "items.filter(x => x.parent === item.index)",
    "this.#rawHead = concatTypedArray(",
    "skeleton = concatTypedArray3(",
    "arr = concatTypedArray3(arr, a,",
    "array = concatTypedArray(array, await this.mobi.loadText(i))",
    "fileposRegex",
    "replaceSeries(str, regex, this.loadResource.bind(this))",
    "new Uint8Array(tagxBuffer.slice(",
    "Uint8Array.from(str, x => x.charCodeAt(0))",
  ])
    expect(source).not.toContain(upstream);
});
