import { describe, expect, it } from "bun:test";
import {
  MAX_PAINTED,
  createHighlighter,
  tokenWindow,
  type HighlightPort,
} from "./code-highlight";
import type { HighlightRequest, HighlightResponse } from "./highlight-protocol";

/** A worker stand-in that answers only when told to, or fails. */
class FakePort implements HighlightPort {
  requests: HighlightRequest[] = [];
  terminated = false;
  private messages: ((event: MessageEvent<HighlightResponse>) => void)[] = [];
  private errors: (() => void)[] = [];

  postMessage(request: HighlightRequest) {
    this.requests.push(request);
  }
  terminate() {
    this.terminated = true;
  }
  addEventListener(
    type: "message" | "error" | "messageerror",
    listener: (event: MessageEvent<HighlightResponse>) => void,
  ) {
    if (type === "message") this.messages.push(listener);
    else this.errors.push(() => listener(new MessageEvent("error")));
  }
  answer(id: number) {
    const data: HighlightResponse = {
      type: "tokens",
      id,
      starts: Uint32Array.from([0]),
      ends: Uint32Array.from([1]),
      types: Uint8Array.from([1]),
    };
    for (const listener of this.messages)
      listener(new MessageEvent("message", { data }));
  }
  fail() {
    for (const listener of this.errors) listener();
  }
}

function setup(deadline = 50) {
  const ports: FakePort[] = [];
  const tokenize = createHighlighter(() => {
    const port = new FakePort();
    ports.push(port);
    return port;
  }, deadline);
  return { ports, tokenize };
}

describe("createHighlighter", () => {
  it("answers each caller with its own tokens", async () => {
    const { ports, tokenize } = setup();
    const first = tokenize("a", "javascript");
    const second = tokenize("b", "javascript");
    ports[0]?.answer(2);
    ports[0]?.answer(1);
    expect((await first)?.id).toBe(1);
    expect((await second)?.id).toBe(2);
    expect(ports).toHaveLength(1);
  });

  it("settles every waiting caller with plain text when a job stalls, then starts a new worker", async () => {
    const { ports, tokenize } = setup();
    const stalled = tokenize("a", "javascript");
    const queued = tokenize("b", "javascript");
    expect(await stalled).toBe(null);
    expect(await queued).toBe(null);
    expect(ports[0]?.terminated).toBe(true);
    const next = tokenize("c", "javascript");
    expect(ports).toHaveLength(2);
    ports[1]?.answer(3);
    expect((await next)?.id).toBe(3);
  });

  it("gives each job in turn its own deadline", async () => {
    const { ports, tokenize } = setup(80);
    const first = tokenize("a", "javascript");
    const second = tokenize("b", "javascript");
    await Bun.sleep(50);
    ports[0]?.answer(1);
    await Bun.sleep(50);
    ports[0]?.answer(2);
    expect((await first)?.id).toBe(1);
    expect((await second)?.id).toBe(2);
    expect(ports[0]?.terminated).toBe(false);
  });

  it("settles waiting callers when the worker fails, then starts a new one", async () => {
    const { ports, tokenize } = setup(10_000);
    const waiting = tokenize("a", "javascript");
    ports[0]?.fail();
    expect(await waiting).toBe(null);
    expect(ports[0]?.terminated).toBe(true);
    void tokenize("b", "javascript");
    expect(ports).toHaveLength(2);
  });
});

describe("tokenWindow", () => {
  const tokens = (count: number) => ({
    starts: Uint32Array.from({ length: count }, (_, index) => index * 2),
    ends: Uint32Array.from({ length: count }, (_, index) => index * 2 + 1),
  });

  it("finds the tokens that start inside the range", () => {
    expect(tokenWindow(tokens(10), 4, 9)).toEqual([2, 5]);
  });

  it("paints at most the limit, however long the range", () => {
    const line = tokens(MAX_PAINTED * 10);
    const [first, end] = tokenWindow(line, 0, Number.MAX_SAFE_INTEGER);
    expect(first).toBe(0);
    expect(end).toBe(MAX_PAINTED);
  });
});
