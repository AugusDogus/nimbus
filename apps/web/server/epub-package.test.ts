import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { zipBomb } from "@nimbus/documents/zip-bomb.testing";
import { epub } from "@/e2e/epub-files";
import { ArchiveContents } from "./archive-contents";
import { EpubPackage } from "./epub-package";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-epub-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function withBook<A>(
  bytes: Uint8Array,
  read: (file: Awaited<ReturnType<typeof opened>>) => Promise<A>,
) {
  const file = await opened(bytes);
  try {
    return await read(file);
  } finally {
    await file.handle.close();
  }
}

async function opened(bytes: Uint8Array) {
  const name = path.join(root, `${crypto.randomUUID()}.epub`);
  await writeFile(name, bytes);
  const handle = await open(name, "r");
  return { handle, stats: await handle.stat() };
}

const facts = (bytes: Uint8Array) =>
  withBook(bytes, (file) =>
    EpubPackage.read(file, new AbortController().signal).then(
      (read) => read.facts,
    ),
  );

describe.skipIf(!ArchiveContents.available())("EpubPackage", () => {
  test("reads the title, author and EPUB 3 cover from the package", async () => {
    expect(
      await facts(await epub({ title: "A Tale", author: "Someone" })),
    ).toEqual({
      title: "A Tale",
      author: "Someone",
      cover: "OEBPS/images/cover.png",
    });
  });

  test("finds an EPUB 2 cover through its meta, and none when unnamed", async () => {
    expect((await facts(await epub({ cover: "epub2" }))).cover).toBe(
      "OEBPS/images/cover.png",
    );
    expect((await facts(await epub({ cover: "none" }))).cover).toBeNull();
  });

  test("reads the cover picture's bytes for a thumbnail", async () => {
    const bytes = await withBook(await epub(), (file) =>
      EpubPackage.cover(file, new AbortController().signal),
    );
    expect(bytes?.subarray(1, 4).toString()).toBe("PNG");
  });

  test("reads no cover whose bytes are not a picture format thumbnails decode", async () => {
    const svg = strToU8(
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"/>',
    );
    const tiff = Uint8Array.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]);
    for (const picture of [svg, tiff]) {
      const book = await epub({
        extra: { "OEBPS/images/cover.png": picture },
      });
      expect(
        await withBook(book, (file) =>
          EpubPackage.cover(file, new AbortController().signal),
        ),
      ).toBeNull();
    }
  });

  test("has no facts for a file that is not a book", async () => {
    const empty = { title: null, author: null, cover: null };
    expect(await facts(strToU8("not a zip at all"))).toEqual(empty);
    expect(await facts(zipSync({ "a.txt": strToU8("a") }))).toEqual(empty);
  });

  test("refuses a container that claims to unpack beyond its cap", async () => {
    expect(
      await facts(zipBomb("META-INF/container.xml", 900 * 1024 * 1024)),
    ).toEqual({ title: null, author: null, cover: null });
  });

  test("refuses a book with more entries than the cap before extracting", async () => {
    const many = Object.fromEntries(
      Array.from({ length: EpubPackage.maxEntries + 1 }, (_, index) => [
        `f${index}`,
        strToU8(""),
      ]),
    );
    const read = await withBook(zipSync(many), async (file) =>
      EpubPackage.directory(file.stats.size, async (position, length) => {
        const buffer = new Uint8Array(length);
        await file.handle.read(buffer, 0, length, position);
        return buffer;
      }),
    );
    expect(read.type).toBe("too-large");
  });
});

describe("EpubPackage.facts", () => {
  const opf = (manifest: string, metadata = "") =>
    `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>  Two
    Lines </dc:title><dc:creator>One</dc:creator><dc:creator>Two</dc:creator>${metadata}</metadata><manifest>${manifest}</manifest></package>`;

  test("joins authors and the title's lines", () => {
    expect(EpubPackage.facts(opf(""), "book.opf")).toEqual({
      title: "Two Lines",
      author: "One, Two",
      cover: null,
    });
  });

  test("reads nested authors' text without walking each one's whole tree", () => {
    const depth = 250;
    const nested = `${"<dc:creator>".repeat(depth)}${"<b/>".repeat(450_000)}${"</dc:creator>".repeat(depth)}`;
    const started = performance.now();
    const found = EpubPackage.facts(
      `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${nested}</metadata></package>`,
      "book.opf",
    );
    expect(found.author).toBeNull();
    // Parsing takes well under a tenth of this; walking every author's tree took seconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("names a JPEG cover the manifest calls image/jpg", () => {
    expect(
      EpubPackage.facts(
        opf(
          '<item id="c" href="c.jpg" media-type="image/jpg" properties="cover-image"/>',
        ),
        "OEBPS/content.opf",
      ).cover,
    ).toBe("OEBPS/c.jpg");
  });

  test("names no cover outside the book, of another scheme or not a picture", () => {
    for (const href of [
      "../../etc/cover.png",
      "https://example.com/cover.png",
      "/cover.png",
    ])
      expect(
        EpubPackage.facts(
          opf(
            `<item id="c" href="${href}" media-type="image/png" properties="cover-image"/>`,
          ),
          "OEBPS/content.opf",
        ).cover,
      ).toBeNull();
    expect(
      EpubPackage.facts(
        opf(
          '<item id="c" href="c.svg" media-type="image/svg+xml" properties="cover-image"/>',
        ),
        "content.opf",
      ).cover,
    ).toBeNull();
    expect(
      EpubPackage.facts(
        opf(
          '<item id="c" href="images/my%20cover.jpg" media-type="image/jpeg"/>',
          '<meta name="cover" content="c"/>',
        ),
        "OEBPS/content.opf",
      ).cover,
    ).toBe("OEBPS/images/my cover.jpg");
  });

  test("reads the package path the container names", () => {
    expect(
      EpubPackage.packagePath(
        '<container><rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
    ).toBe("OPS/package.opf");
    expect(EpubPackage.packagePath("<container/>")).toBeNull();
  });
});
