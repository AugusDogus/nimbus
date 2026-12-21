import { afterEach, expect, spyOn, test } from "bun:test";
import { KindleFile } from "./kindle-file";

let served: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | null = null;
afterEach(() => {
  served?.mockRestore();
  served = null;
});

test("reads the first range no further than the bytes it says it holds", async () => {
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
        headers: { "content-range": "bytes 0-65535/1000000" },
      },
    );
  served = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
  const opened = await KindleFile.open(
    `https://example.test/${crypto.randomUUID()}.mobi`,
    new AbortController().signal,
  );
  expect(opened).toMatchObject({ type: "unreadable" });
  expect(pulled).toBeLessThan(1024 * 1024);
});

test("names the version the page read on the first request, and a replaced book fails it", async () => {
  const sent: (string | null)[] = [];
  const respond = async (_input: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("if-match"));
    return new Response(null, { status: 412 });
  };
  served = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
  const opened = await KindleFile.open(
    `https://example.test/${crypto.randomUUID()}.mobi`,
    new AbortController().signal,
    '"1:2:3"',
  );
  expect(sent).toEqual(['"1:2:3"']);
  expect(opened.type === "unreadable" && opened.message).toContain(
    "changed after this page opened",
  );
});
