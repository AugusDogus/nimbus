import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mobi, recordStart, withRecords } from "@/e2e/mobi-files";
import type { OpenedArchive } from "./archive-contents";
import { MobiHeader, type MobiRead } from "./mobi-header";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "nimbus-mobi-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function withBook<A>(
  bytes: Uint8Array,
  reading: (file: OpenedArchive) => Promise<A>,
) {
  const name = path.join(root, `${crypto.randomUUID()}.mobi`);
  await writeFile(name, bytes);
  const handle = await open(name, "r");
  try {
    return await reading({ handle, stats: await handle.stat() });
  } finally {
    await handle.close();
  }
}

const read = (bytes: Uint8Array) =>
  withBook(bytes, (file) => MobiHeader.read(file));
const facts = async (bytes: Uint8Array) => {
  const found = await read(bytes);
  if (found.type !== "ready") throw new Error(`Damaged: ${found.reason}`);
  return found.facts;
};
const reason = (found: MobiRead) =>
  found.type === "damaged" ? found.reason : null;

/** Where record 0's MOBI header starts, and the EXTH header after the fixture's 264 bytes. */
const header = (book: Uint8Array) => recordStart(book, 0);
const exthAt = (book: Uint8Array) => header(book) + 16 + 264;

/** A copy of `book` changed through `change`. */
function changed(
  book: Uint8Array,
  change: (view: DataView, bytes: Uint8Array) => void,
) {
  const bytes = book.slice();
  change(new DataView(bytes.buffer), bytes);
  return bytes;
}

/** The byte offset of EXTH record type `type` in `book`, found by walking its records. */
function exthRecord(book: Uint8Array, type: number) {
  const view = new DataView(book.buffer, book.byteOffset);
  const at = exthAt(book);
  let next = at + 12;
  for (let n = 0; n < view.getUint32(at + 8); n++) {
    if (view.getUint32(next) === type) return next;
    next += view.getUint32(next + 4);
  }
  throw new Error(`No EXTH record ${type}.`);
}

/**
 * `book` as a combination file: its EXTH thumbnail record becomes the KF8 boundary (121),
 * naming a second record 0 appended at its end, a copy of the first with `encryption`.
 */
function combination(
  book: Uint8Array,
  encryption: number,
  at?: number,
  kf8Bytes = Infinity,
) {
  const thumbnail = exthRecord(book, 202) - header(book);
  return withRecords(book, (records) => {
    const [record0] = records;
    if (!record0) throw new Error("The book has no record 0.");
    const kf8 = record0.slice();
    new DataView(kf8.buffer).setUint16(12, encryption);
    const view = new DataView(record0.buffer);
    view.setUint32(thumbnail, 121);
    view.setUint32(thumbnail + 8, at ?? records.length);
    return [...records, kf8.slice(0, kf8Bytes)];
  });
}

describe("MobiHeader", () => {
  test("reads the title, author and cover of MOBI and KF8 books", async () => {
    for (const format of ["mobi", "azw3"] as const) {
      const book = await mobi({ format, title: "A Tale", author: "Someone" });
      const found = await facts(book);
      expect(found).toMatchObject({
        title: "A Tale",
        author: "Someone",
        protection: "none",
      });
      expect(found.cover).toBeGreaterThan(0);
      const pictures = await withBook(book, (file) => MobiHeader.cover(file));
      expect(pictures?.subarray(1, 4)).toEqual(new TextEncoder().encode("PNG"));
    }
  });

  test("takes the full name without an EXTH title, and the thumbnail without a cover", async () => {
    const book = await mobi({ title: "Full Name", cover: "thumbnail" });
    const untitled = changed(book, (view) =>
      view.setUint32(exthRecord(book, 503), 999),
    );
    const found = await facts(untitled);
    expect(found.title).toBe("Full Name");
    expect((await facts(await mobi({ cover: "none" }))).cover).toBeNull();
  });

  test("names a cover only by its own record, one past the thumbnail's", async () => {
    const withCover = await facts(await mobi({ cover: "cover" }));
    const withThumbnail = await facts(await mobi({ cover: "thumbnail" }));
    expect(withThumbnail.cover).toBe((withCover.cover ?? 0) + 1);
  });

  test("says a copy-protected book is protected, and still reads its title and cover", async () => {
    const found = await facts(await mobi({ encryption: 2, title: "Locked" }));
    expect(found).toMatchObject({ title: "Locked", protection: "protected" });
    expect(found.cover).not.toBeNull();
    expect((await facts(await mobi({ encryption: 1 }))).protection).toBe(
      "protected",
    );
  });

  test("says a combination book is protected when its KF8 rendition is, as Foliate would read that one", async () => {
    const book = await mobi({ cover: "thumbnail" });
    expect((await facts(combination(book, 2))).protection).toBe("protected");
    expect((await facts(combination(book, 0))).protection).toBe("none");
    // A boundary past the record list names no rendition: Foliate reads record 0's.
    expect((await facts(combination(book, 2, 9999))).protection).toBe("none");
  });

  test("cannot tell a combination book is unprotected when its KF8 record ends before the encryption field", async () => {
    const plain = await mobi({ cover: "thumbnail" });
    expect((await facts(combination(plain, 0, undefined, 13))).protection).toBe(
      "unknown",
    );
    const locked = await mobi({ cover: "thumbnail", encryption: 2 });
    expect(
      (await facts(combination(locked, 0, undefined, 13))).protection,
    ).toBe("protected");
  });

  test("keeps a copy-protected book protected however its other headers are damaged, and says when it cannot tell", async () => {
    const damagedExth = (book: Uint8Array) =>
      changed(book, (view) => view.setUint32(exthAt(book) + 8, 50));
    const locked = await read(damagedExth(await mobi({ encryption: 2 })));
    expect(locked).toMatchObject({ type: "damaged", protection: "protected" });
    const plain = await read(damagedExth(await mobi()));
    expect(plain).toMatchObject({ type: "damaged", protection: "unknown" });
    const cut = await read((await mobi({ encryption: 2 })).slice(0, 60));
    expect(cut).toMatchObject({ type: "damaged", protection: "unknown" });
  });

  test("decodes entities and Windows-1252 text, and caps long titles", async () => {
    expect(
      (
        await facts(
          await mobi({ title: "Salt &amp; Iron &#x2014; &#8220;1&#8221;" }),
        )
      ).title,
    ).toBe("Salt & Iron \u2014 \u201c1\u201d");
    expect(
      (await facts(await mobi({ title: "x".repeat(10_000) }))).title,
    ).toHaveLength(500);
    const book = await mobi({ title: "Caf\u00e9" });
    const latin = changed(book, (view, bytes) => {
      view.setUint32(header(book) + 28, 1252);
      // "é" as Windows-1252, in the full name, with no EXTH title to take first.
      view.setUint32(exthRecord(book, 503), 999);
      const name = header(book) + view.getUint32(header(book) + 84);
      bytes.set([0x43, 0x61, 0x66, 0xe9, 0x20], name);
    });
    expect((await facts(latin)).title).toBe("Caf\u00e9");
  });

  test("refuses files that are not MOBI books or are cut short", async () => {
    const book = await mobi();
    expect(reason(await read(new Uint8Array(40)))).toContain("shorter");
    expect(
      reason(
        await read(
          changed(book, (_, bytes) =>
            bytes.set(new TextEncoder().encode("TEXtREAd"), 60),
          ),
        ),
      ),
    ).toContain("not a MOBI");
    expect((await read(book.subarray(0, 100))).type).toBe("damaged");
    expect((await read(book.subarray(0, header(book) + 40))).type).toBe(
      "damaged",
    );
  });

  test("refuses record lists that leave the file or run backwards", async () => {
    const book = await mobi();
    expect(
      reason(await read(changed(book, (view) => view.setUint16(76, 0xffff)))),
    ).toContain("record list");
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(78 + 8, book.length + 10)),
        ),
      ),
    ).toContain("outside the file");
    expect(
      reason(
        await read(
          changed(book, (view) =>
            view.setUint32(78 + 16, view.getUint32(78 + 8) - 1),
          ),
        ),
      ),
    ).toContain("outside the file");
    // Record 0 starting inside the record list itself.
    expect(
      reason(await read(changed(book, (view) => view.setUint32(78, 80)))),
    ).toContain("outside the file");
  });

  test("refuses a record 0 larger than headers ever are", async () => {
    const book = await mobi({
      padding: MobiHeader.maxHeaderRecordBytes + 1024,
    });
    const end = book.length;
    const count = new DataView(book.buffer).getUint16(76);
    const huge = changed(book, (view) => {
      for (let n = 1; n < count; n++) view.setUint32(78 + n * 8, end);
    });
    expect(reason(await read(huge))).toContain("record 0 is");
  });

  test("refuses MOBI and EXTH headers that claim more than record 0 holds", async () => {
    const book = await mobi();
    const at = header(book);
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(at + 20, 0x7fffffff)),
        ),
      ),
    ).toContain("MOBI header claims");
    expect(
      reason(await read(changed(book, (view) => view.setUint32(at + 20, 8)))),
    ).toContain("MOBI header claims");
    expect(
      reason(
        await read(
          changed(book, (_, bytes) => bytes.set([0, 0, 0, 0], at + 16)),
        ),
      ),
    ).toContain("no MOBI header");
    const exth = exthAt(book);
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(exth + 4, 0xffffff00)),
        ),
      ),
    ).toContain("EXTH header claims");
    expect(
      reason(
        await read(
          changed(book, (view) =>
            view.setUint32(exth + 8, MobiHeader.maxExthRecords + 1),
          ),
        ),
      ),
    ).toContain("records");
    expect(
      reason(await read(changed(book, (view) => view.setUint32(exth + 8, 50)))),
    ).toContain("EXTH record");
    expect(
      reason(
        await read(changed(book, (_, bytes) => bytes.set([0, 0, 0, 0], exth))),
      ),
    ).toContain("no magic");
  });

  test("refuses EXTH records shorter than their own header or past it", async () => {
    const book = await mobi();
    const author = exthRecord(book, 100);
    expect(
      reason(
        await read(changed(book, (view) => view.setUint32(author + 4, 0))),
      ),
    ).toContain("claims more");
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(author + 4, 0xfffffff0)),
        ),
      ),
    ).toContain("claims more");
  });

  test("refuses a full name outside record 0", async () => {
    const book = await mobi();
    const at = header(book);
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(at + 84, 0xfffffff0)),
        ),
      ),
    ).toContain("full name");
    expect(
      reason(
        await read(
          changed(book, (view) => view.setUint32(at + 88, 0xfffffff0)),
        ),
      ),
    ).toContain("full name");
  });

  test("names no cover past the record list, and draws none from bytes that are not a picture", async () => {
    const book = await mobi();
    const offset = exthRecord(book, 201) + 8;
    expect(
      (await facts(changed(book, (view) => view.setUint32(offset, 0x7ffffff0))))
        .cover,
    ).toBeNull();
    expect(
      (
        await facts(
          changed(book, (view) =>
            view.setUint32(header(book) + 108, 0xffffffff),
          ),
        )
      ).cover,
    ).toBeNull();
    const cover = (await facts(book)).cover ?? 0;
    const notPicture = changed(book, (_, bytes) =>
      bytes.set(new TextEncoder().encode("<svg"), recordStart(book, cover)),
    );
    expect((await facts(notPicture)).cover).toBe(cover);
    expect(
      await withBook(notPicture, (file) => MobiHeader.cover(file)),
    ).toBeNull();
  });
});
