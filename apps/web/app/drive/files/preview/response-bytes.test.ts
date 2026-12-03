import { describe, expect, it } from "bun:test";
import { ResponseBytes } from "./response-bytes";

/** A response of `count` chunks of `size` bytes with no length, counting the chunks pulled. */
function chunked(count: number, size: number) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled === count) return controller.close();
      state.pulled += 1;
      controller.enqueue(new Uint8Array(size).fill(state.pulled));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body), state };
}

describe("ResponseBytes.read", () => {
  it("reads a body with no length whole when it fits", async () => {
    const { response } = chunked(3, 4);
    expect(await ResponseBytes.read(response, 12)).toEqual(
      Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]),
    );
  });

  it("stops and cancels a body with no length once it passes the limit", async () => {
    const { response, state } = chunked(1_000, 1024);
    expect(await ResponseBytes.read(response, 10 * 1024)).toBe("too-large");
    expect(state.cancelled).toBe(true);
    // Read one chunk past the limit, and perhaps one the stream queued ahead.
    expect(state.pulled).toBeLessThanOrEqual(13);
  });

  it("refuses a body whose length says it is too large without reading it", async () => {
    const state = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull() {
        state.pulled += 1;
      },
      cancel() {
        state.cancelled = true;
      },
    });
    const response = new Response(body, {
      headers: { "content-length": String(10 * 1024) },
    });
    expect(await ResponseBytes.read(response, 1024)).toBe("too-large");
    expect(state.cancelled).toBe(true);
  });

  it("does not trust a length smaller than the body", async () => {
    const { response, state } = chunked(100, 1024);
    response.headers.set("content-length", "10");
    expect(await ResponseBytes.read(response, 4096)).toBe("too-large");
    expect(state.pulled).toBeLessThan(10);
  });
});
