import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { BookArchive, BookUnreadable } from "./book-archive";

/**
 * Serves `bytes` as the preview URL does: a byte range when asked for one, or the whole file
 * when `whole`, counting the bytes sent.
 */
function serve(bytes: Uint8Array, whole = false) {
  const sent = { bytes: 0 };
  const respond = async (_input: unknown, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range") ?? "";
    const headers = { etag: '"book"' };
    if (whole) {
      sent.bytes += bytes.byteLength;
      return new Response(bytes.slice(), { status: 200, headers });
    }
    const suffix = /^bytes=-(\d+)$/.exec(range);
    const span = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = suffix
      ? Math.max(0, bytes.byteLength - Number(suffix[1]))
      : Number(span?.[1] ?? 0);
    const end = suffix
      ? bytes.byteLength - 1
      : Math.min(Number(span?.[2] ?? 0), bytes.byteLength - 1);
    const body = bytes.slice(start, end + 1);
    sent.bytes += body.byteLength;
    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${start}-${end}/${bytes.byteLength}`,
      },
    });
  };
  served = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
  return sent;
}

let served: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | null = null;
afterEach(() => {
  served?.mockRestore();
  served = null;
});

/** Why opening the book at a new address failed, or null when it opened. */
const refusal = () =>
  BookArchive.open(url(), signal()).then(
    () => null,
    (error: unknown) => error,
  );

/**
 * A ZIP whose end record claims a one-entry directory of 47 bytes at the start, followed by
 * `padding` bytes: the ZIP reader recomputes the directory as everything from there to the end
 * record, far more than the record claims.
 */
function misdirected(padding: number) {
  const name = strToU8("a");
  const header = new Uint8Array(46 + name.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(28, name.byteLength, true);
  header.set(name, 46);
  const end = new Uint8Array(22);
  const record = new DataView(end.buffer);
  record.setUint32(0, 0x06054b50, true);
  record.setUint16(8, 1, true);
  record.setUint16(10, 1, true);
  record.setUint32(12, header.byteLength, true);
  record.setUint32(16, 0, true);
  const bytes = new Uint8Array(header.byteLength + padding + end.byteLength);
  bytes.set(header, 0);
  bytes.set(end, header.byteLength + padding);
  return bytes;
}

const url = () => `https://example.test/book-${crypto.randomUUID()}`;
const signal = () => new AbortController().signal;

describe("BookArchive.open", () => {
  it("reads a book's entries through byte ranges", async () => {
    serve(zipSync({ "a.txt": strToU8("hello") }));
    const archive = await BookArchive.open(url(), signal());
    expect(await archive.loadText("a.txt")).toBe("hello");
  });

  it("refuses a directory larger than it claims before fetching it", async () => {
    const sent = serve(misdirected(20 * 1024 * 1024));
    expect(await refusal()).toBeInstanceOf(BookUnreadable);
    expect(sent.bytes).toBeLessThan(1024 * 1024);
  });

  it("refuses a book once it extracts four times its size, and at least 256 MB, in all", async () => {
    const entry = new Uint8Array(60 * 1024 * 1024);
    const names = Array.from({ length: 5 }, (_, n) => `${n}.bin`);
    serve(
      zipSync(Object.fromEntries(names.map((name) => [name, entry])), {
        level: 1,
      }),
    );
    const archive = await BookArchive.open(url(), signal());
    for (const name of names.slice(0, 4))
      expect((await archive.loadBlob(name))?.size).toBe(entry.byteLength);
    await expect(archive.loadBlob("4.bin")).rejects.toBeInstanceOf(
      BookUnreadable,
    );
  });

  it("reads its pages again and again past the budget, counting each one once", async () => {
    const entry = new Uint8Array(40 * 1024 * 1024);
    const names = Array.from({ length: 4 }, (_, n) => `${n}.bin`);
    serve(
      zipSync(Object.fromEntries(names.map((name) => [name, entry])), {
        level: 1,
      }),
    );
    const archive = await BookArchive.open(url(), signal());
    // 320 MB extracted in all, 160 MB of distinct pages.
    for (const name of [...names, ...names])
      expect((await archive.loadBlob(name))?.size).toBe(entry.byteLength);
  });

  it("reads the first range no further than the bytes it says it holds", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    const respond = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            // A body far longer than its range, as a broken or hostile server might send.
            if (pulled >= 32 * 1024 * 1024) controller.close();
            else {
              pulled += chunk.byteLength;
              controller.enqueue(chunk);
            }
          },
        }),
        {
          status: 206,
          headers: { "content-range": "bytes 934464-999999/1000000" },
        },
      );
    served = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
    );
    expect(await refusal()).toBeInstanceOf(BookUnreadable);
    expect(pulled).toBeLessThan(1024 * 1024);
  });

  it("names the version the page read on the first request, and a replaced book fails it", async () => {
    const sent: (string | null)[] = [];
    const respond = async (_input: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("if-match"));
      return new Response(null, { status: 412 });
    };
    served = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
    );
    const refused = await BookArchive.open(url(), signal(), '"1:2:3"').then(
      () => null,
      (error: unknown) => error,
    );
    expect(sent).toEqual(['"1:2:3"']);
    expect(refused).toBeInstanceOf(BookUnreadable);
    expect(String(refused)).toContain("changed after this page opened");
  });

  it("refuses the same directory in a book sent whole", async () => {
    serve(misdirected(20 * 1024 * 1024), true);
    expect(await refusal()).toBeInstanceOf(BookUnreadable);
  });
});
