import { describe, expect, test } from "bun:test";
import { zlibSync } from "fflate";
import { fileURLToPath } from "node:url";
import { mobi, withRecords } from "@/e2e/mobi-files";

/**
 * Hostile Kindle books against Foliate's MOBI reader as the patch bounds it
 * (patches/foliate-js@1.0.1.patch), each opened by foliate-mobi.harness.ts in a process of its
 * own. A book that would hang or exhaust the reader instead stops the process at `deadline`, so
 * the test fails at once rather than taking the machine with it.
 */
const harness = fileURLToPath(
  new URL("./foliate-mobi.harness.ts", import.meta.url),
);
const deadline = 4000;

/** How the harness ended: its line of JSON, or `{ ended: "hung" }` when it was killed. */
async function run(
  book: Uint8Array<ArrayBuffer>,
  action = "open",
): Promise<unknown> {
  const child = Bun.spawn({
    cmd: [process.execPath, harness, action],
    stdin: new Blob([book]),
    stdout: "pipe",
    stderr: "ignore",
    timeout: deadline,
    killSignal: "SIGKILL",
  });
  const [out] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (child.signalCode !== null) return { ended: "hung" };
  return JSON.parse(out.trim().split("\n").at(-1) ?? "null");
}

const ascii = (text: string) => new TextEncoder().encode(text);
const view = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Where the generated book's records sit, counted from the end. */
const fromEnd = { eof: 1, fdst: 2, skelData: 3 } as const;

/**
 * A MOBI 6 book whose one text record, `text`, is HUFF/CDIC compressed with `entries` as its
 * dictionary. `code` gives each first byte's entry in the HUFF table: by default one found code
 * of eight bits naming dictionary entry `byte`.
 */
async function huffBook(
  entries: readonly { bytes: Uint8Array; literal: boolean }[],
  text: Uint8Array,
  code = (byte: number) => ((byte * 2) << 8) | 0x80 | 8,
) {
  const huff = new Uint8Array(16 + 1024 + 256);
  huff.set(ascii("HUFF"));
  view(huff).setUint32(8, 16);
  view(huff).setUint32(12, 16 + 1024);
  for (let byte = 0; byte < 256; byte++)
    view(huff).setUint32(16 + byte * 4, code(byte));
  const offsets = entries.length * 2;
  const bodies = entries.map(({ bytes, literal }) => {
    const body = new Uint8Array(2 + bytes.length);
    view(body).setUint16(0, (literal ? 0x8000 : 0) | bytes.length);
    body.set(bytes, 2);
    return body;
  });
  const size = bodies.reduce((sum, body) => sum + body.length, 0);
  const cdic = new Uint8Array(16 + offsets + size);
  cdic.set(ascii("CDIC"));
  view(cdic).setUint32(4, 16);
  view(cdic).setUint32(8, entries.length);
  view(cdic).setUint32(12, 16);
  let at = offsets;
  bodies.forEach((body, n) => {
    view(cdic).setUint16(16 + n * 2, at);
    cdic.set(body, 16 + at);
    at += body.length;
  });
  return withRecords(await mobi({ cover: "none" }), (records) => {
    const first = records.length;
    const [record0] = records;
    if (!record0) throw new Error("The book has no record 0.");
    view(record0).setUint16(0, 17480);
    view(record0).setUint16(8, 1);
    view(record0).setUint32(112, first);
    view(record0).setUint32(116, 2);
    records[1] = text;
    return [...records, huff, cdic];
  });
}

/** `book` with record `n`, counted from the end, changed through `change`. */
function changedRecord(
  book: Uint8Array,
  fromLast: number,
  change: (record: Uint8Array) => void,
) {
  return withRecords(book, (records) => {
    const record = records[records.length - fromLast];
    if (!record)
      throw new Error(`The book has no record ${fromLast} from its end.`);
    change(record);
    return records;
  });
}

/**
 * A KF8 book whose style sheet imports a chain of `length` style sheets, each an embedded
 * resource importing the next.
 */
async function chained(length: number) {
  const book = await mobi({
    format: "azw3",
    css: "@import url(kindle:embed:ZZZZ?mime=text/css);",
  });
  return withRecords(book, (records) => {
    const [record0] = records;
    if (!record0) throw new Error("The book has no record 0.");
    const resourceStart = view(record0).getUint32(108);
    // `kindle:embed:` names a resource by its place after the first, plus one, in base 32.
    const embed = (record: number) =>
      (record - resourceStart + 1).toString(32).toUpperCase().padStart(4, "0");
    const first = records.length;
    const sheets = Array.from({ length }, (_, n) =>
      ascii(
        n + 1 < length
          ? `@import url(kindle:embed:${embed(first + n + 1)}?mime=text/css);`
          : "p { margin: 0; }",
      ),
    );
    // The book's own style sheet names the first of them.
    const placeholder = "kindle:embed:ZZZZ";
    const sheet = records.find((record) =>
      new TextDecoder().decode(record).includes(placeholder),
    );
    if (!sheet)
      throw new Error("The style sheet's import is split across records.");
    sheet.set(
      ascii(`kindle:embed:${embed(first)}`),
      new TextDecoder().decode(sheet).indexOf(placeholder),
    );
    return [...records, ...sheets];
  });
}

describe("Foliate's MOBI reader", () => {
  test("reads generated MOBI and KF8 books, and HUFF/CDIC text", async () => {
    for (const format of ["mobi", "azw3"] as const)
      expect(await run(await mobi({ format }), "sections")).toMatchObject({
        ended: "resolved",
      });
    const literal = (text: string) => ({ bytes: ascii(text), literal: true });
    const book = await huffBook(
      [
        literal("<html><body>Hello, "),
        literal("world</body></html>"),
        { bytes: Uint8Array.from([0, 1]), literal: false },
      ],
      Uint8Array.from([2]),
    );
    expect(await run(book)).toMatchObject({
      ended: "resolved",
      text: "<html><body>Hello, world</body></html>",
    });
  });

  test("stops HUFF/CDIC text past its decoded budget, however its dictionary nests", async () => {
    // Each entry is twice the one before it: entry 40 alone is a terabyte.
    const entries = [
      { bytes: ascii("A"), literal: true },
      ...Array.from({ length: 40 }, (_, n) => ({
        bytes: Uint8Array.from([n, n]),
        literal: false,
      })),
    ];
    expect(
      await run(await huffBook(entries, Uint8Array.from([40]))),
    ).toMatchObject({
      ended: "rejected",
      name: "DecodeLimitError",
    });
  });

  test("refuses HUFF codes that read no bits, and entries that hold themselves", async () => {
    const entry = [{ bytes: ascii("A"), literal: true }];
    const empty = await huffBook(entry, Uint8Array.from([0]), () => 0x80);
    expect(await run(empty)).toMatchObject({ ended: "rejected" });
    const itself = await huffBook(
      [{ bytes: Uint8Array.from([0]), literal: false }],
      Uint8Array.from([0]),
    );
    expect(await run(itself)).toMatchObject({ ended: "rejected" });
  });

  test("stops HUFF/CDIC text past its symbols, even symbols that decode to nothing", async () => {
    const book = await huffBook(
      [{ bytes: new Uint8Array(0), literal: true }],
      new Uint8Array(1024 * 1024),
    );
    expect(await run(book)).toMatchObject({
      ended: "rejected",
      name: "DecodeLimitError",
    });
  });

  test("stops an index whose tag table, walked for every entry, is too much work", async () => {
    const tags = 60_000;
    const entries = 1 << 17;
    const book = withRecords(await mobi({ format: "azw3" }), (records) => {
      const header = new Uint8Array(192 + 12 + 4 * tags);
      header.set(ascii("INDX"));
      view(header).setUint32(4, 192);
      view(header).setUint32(24, 1);
      view(header).setUint32(28, 65001);
      header.set(ascii("TAGX"), 192);
      view(header).setUint32(192 + 4, 12 + 4 * tags);
      view(header).setUint32(192 + 8, 1);
      // Every tag only ends a control byte, so the walk itself is the work.
      for (let n = 0; n < tags; n++) header[192 + 12 + n * 4 + 3] = 1;
      // Every entry is the same one-letter name, listed again and again.
      const idxt = 192 + 3;
      const data = new Uint8Array(idxt + 4 + 2 * entries);
      data.set(ascii("INDX"));
      view(data).setUint32(4, 192);
      view(data).setUint32(20, idxt);
      view(data).setUint32(24, entries);
      data.set([1, 0x41, 0], 192);
      data.set(ascii("IDXT"), idxt);
      for (let n = 0; n < entries; n++)
        view(data).setUint16(idxt + 4 + n * 2, 192);
      records[records.length - fromEnd.skelData - 1] = header;
      records[records.length - fromEnd.skelData] = data;
      return records;
    });
    expect(await run(book)).toMatchObject({ ended: "rejected" });
  });

  test("refuses EXTH records that never advance", async () => {
    const book = withRecords(await mobi(), (records) => {
      const [record0] = records;
      if (!record0) throw new Error("The book has no record 0.");
      // The EXTH header follows the generated 264-byte MOBI header.
      // Its first record, of no type Foliate keeps, then claims no length.
      view(record0).setUint32(16 + 264 + 8, 0xffffffff);
      view(record0).setUint32(16 + 264 + 12, 0);
      view(record0).setUint32(16 + 264 + 12 + 4, 0);
      return records;
    });
    expect(await run(book)).toMatchObject({ ended: "rejected" });
  });

  test("allocates no table for more FDST entries than its record holds", async () => {
    const book = changedRecord(
      await mobi({ format: "azw3" }),
      fromEnd.fdst,
      (fdst) => view(fdst).setUint32(8, 0xfffffff0),
    );
    expect(await run(book)).toMatchObject({ ended: "resolved" });
  });

  test("refuses index values that run past their record", async () => {
    // The first skeleton's control byte claims its first tag's values by their byte count,
    // which is far more than the record holds.
    const book = changedRecord(
      await mobi({ format: "azw3" }),
      fromEnd.skelData,
      (record) => {
        record[192 + 1 + 14] = 0x07;
        record[192 + 1 + 14 + 1] = 0xff;
      },
    );
    expect(await run(book)).toMatchObject({ ended: "rejected" });
  });

  test("scans unclosed MOBI 6 tags once, however many page breaks and positions they name", async () => {
    const text = ascii(
      `<html><body>${"<mbp:pagebreak filepos=1 ".repeat(40_000)}`,
    );
    const book = withRecords(await mobi({ cover: "none" }), (records) => {
      const [record0, ...rest] = records;
      if (!record0) throw new Error("The book has no record 0.");
      const textRecords = Array.from(
        { length: Math.ceil(text.length / 4096) },
        (_, n) => text.slice(n * 4096, (n + 1) * 4096),
      );
      view(record0).setUint16(8, textRecords.length);
      // The pictures and the end marker after the text move up behind it.
      const firstImage = view(record0).getUint32(108);
      const after = rest.slice(firstImage - 1);
      view(record0).setUint32(108, 1 + textRecords.length);
      return [record0, ...textRecords, ...after];
    });
    expect(await run(book)).toMatchObject({ ended: "resolved" });
  });

  test("refuses MOBI 6 text past 32 MB as too large, before joining it", async () => {
    const record = ascii("<p>x</p>".repeat(8192));
    const textRecords = Array.from(
      { length: (32 * 1024 * 1024) / record.length + 1 },
      () => record,
    );
    const book = withRecords(await mobi({ cover: "none" }), (records) => {
      const [record0, ...rest] = records;
      if (!record0) throw new Error("The book has no record 0.");
      view(record0).setUint16(8, textRecords.length);
      const firstImage = view(record0).getUint32(108);
      const after = rest.slice(firstImage - 1);
      view(record0).setUint32(108, 1 + textRecords.length);
      return [record0, ...textRecords, ...after];
    });
    expect(await run(book)).toMatchObject({ ended: "too-large", text: "" });
  });

  test("refuses KF8 resources that refer back to themselves, or nest too deeply", async () => {
    const itself = await mobi({
      format: "azw3",
      css: "@import url(kindle:flow:0001?mime=text/css);",
    });
    expect(await run(itself, "sections")).toMatchObject({ ended: "rejected" });
    expect(await run(await chained(3), "sections")).toMatchObject({
      ended: "resolved",
    });
    expect(await run(await chained(20), "sections")).toMatchObject({
      ended: "rejected",
    });
  });

  test("decodes nothing of a combination book whose KF8 rendition is encrypted", async () => {
    const book = withRecords(await mobi({ cover: "thumbnail" }), (records) => {
      const [record0] = records;
      if (!record0) throw new Error("The book has no record 0.");
      const kf8 = record0.slice();
      view(kf8).setUint16(12, 2);
      // The EXTH thumbnail record, the generated header's last, becomes the KF8 boundary.
      const exth = 16 + 264;
      let next = exth + 12;
      for (let n = 0; n < view(record0).getUint32(exth + 8); n++) {
        if (view(record0).getUint32(next) === 202) {
          view(record0).setUint32(next, 121);
          view(record0).setUint32(next + 8, records.length);
        }
        next += view(record0).getUint32(next + 4);
      }
      return [...records, kf8];
    });
    expect(await run(book)).toMatchObject({ ended: "protected" });
  });

  test("stops decoding once its signal aborts, and loads no page once closed", async () => {
    for (const format of ["mobi", "azw3"] as const) {
      const book = await mobi({ format });
      expect(await run(book, "aborted")).toMatchObject({
        ended: "rejected",
        name: "AbortError",
      });
      expect(await run(book, "closed")).toMatchObject({
        ended: "rejected",
        name: "AbortError",
      });
    }
  });

  test("stops a compressed font past its decoded budget, without inflating it whole", async () => {
    const data = zlibSync(new Uint8Array(80 * 1024 * 1024));
    const font = new Uint8Array(24 + data.length);
    font.set(ascii("FONT"));
    view(font).setUint32(4, 80 * 1024 * 1024);
    view(font).setUint32(8, 1);
    view(font).setUint32(12, 24);
    font.set(data, 24);
    // The book's cover is its first picture: make it the font.
    const book = withRecords(await mobi(), (records) => {
      const [record0] = records;
      if (!record0) throw new Error("The book has no record 0.");
      records[view(record0).getUint32(108)] = font;
      return records;
    });
    expect(await run(book, "cover")).toMatchObject({
      ended: "rejected",
      name: "DecodeLimitError",
    });
  });
});
