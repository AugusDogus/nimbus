import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContentIndex } from "@nimbus/api/content-index";
import { ContentQuery } from "@nimbus/api/content-query";
import {
  contentIndexDelayMs,
  createContentIndexBridge,
  type ContentIndexPort,
} from "./content-index-bridge";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "./content-index-protocol";

function harness() {
  const posted: ContentIndexInbound[][] = [];
  const ports: ContentIndexPort[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  const intervals: { run: () => void; ms: number }[] = [];
  const logged: string[] = [];
  let clock = 0;
  const bridge = createContentIndexBridge({
    spawn: () => {
      const messages: ContentIndexInbound[] = [];
      posted.push(messages);
      const port: ContentIndexPort = {
        postMessage: (message) => messages.push(message),
        terminate: () => {},
        onmessage: null,
        onerror: null,
      };
      ports.push(port);
      return port;
    },
    root: () => "/data",
    database: () => "/config/content-index.db",
    delayMs: 1000,
    restartMs: 5000,
    log: {
      info: (line) => logged.push(line),
      error: (line) => logged.push(line),
    },
    setTimeout: (run, ms) => {
      timers.push({ run, ms });
      return {};
    },
    setInterval: (run, ms) => {
      intervals.push({ run, ms });
      return {};
    },
    now: () => clock,
  });
  return {
    bridge,
    posted,
    ports,
    timers,
    intervals,
    logged,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("content index bridge", () => {
  it("starts the worker after the delay, and forwards events only once it runs", () => {
    const { bridge, posted, timers } = harness();
    bridge.start();
    bridge.changed("/data/early.txt");
    expect(posted).toEqual([]);
    expect(timers.map((timer) => timer.ms)).toEqual([1000]);
    timers[0]?.run();
    bridge.changed("/data/a.txt");
    bridge.relocated("Old", "New");
    bridge.rescan();
    expect(posted[0]).toEqual([
      { type: "start", root: "/data", database: "/config/content-index.db" },
      { type: "changed", path: "/data/a.txt" },
      { type: "relocated", from: "Old", to: "New" },
      { type: "rescan" },
    ]);
  });

  it("pauses indexing while the server's event loop runs late", () => {
    const { bridge, posted, timers, intervals, advance } = harness();
    bridge.start();
    timers[0]?.run();
    const tick = intervals[0];
    if (!tick) throw new Error("No lag check");
    advance(110);
    tick.run();
    advance(300);
    tick.run();
    expect(posted[0]?.slice(1)).toEqual([{ type: "pause", ms: 2000 }]);
  });

  it("starts a failed worker again later, and stops for good when asked", () => {
    const { bridge, posted, ports, timers, logged } = harness();
    bridge.start();
    timers[0]?.run();
    ports[0]?.onerror?.(new ErrorEvent("error", { message: "boom" }));
    expect(logged[0]).toContain("boom");
    expect(timers[1]?.ms).toBe(5000);
    timers[1]?.run();
    expect(posted).toHaveLength(2);
    bridge.stop();
    expect(posted[1]?.at(-1)).toEqual({ type: "stop" });
    bridge.changed("/data/after.txt");
    expect(posted[1]?.at(-1)).toEqual({ type: "stop" });
  });
});

describe("content index worker", () => {
  it("crawls a drive into the database it is given, and stops when asked", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nimbus-index-worker-"));
    const root = path.join(directory, "data");
    mkdirSync(root);
    writeFileSync(path.join(root, "notes.md"), "Deposit due Friday");
    const database = path.join(directory, "content-index.db");
    const worker = new Worker(
      new URL("./content-index.worker.ts", import.meta.url),
      { type: "module" },
    );
    try {
      const crawled = Promise.withResolvers<ContentIndexOutbound>();
      worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) =>
        crawled.resolve(event.data);
      worker.postMessage({ type: "start", root, database });
      expect(await crawled.promise).toMatchObject({
        type: "crawled",
        report: { files: 1, read: 1, crawled: true },
      });
      const stopped = Promise.withResolvers<ContentIndexOutbound>();
      worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) =>
        stopped.resolve(event.data);
      worker.postMessage({ type: "stop" });
      expect(await stopped.promise).toEqual({ type: "stopped" });
      const reader = ContentIndex.openReader(database);
      const query = ContentQuery.parse("deposit ");
      if (!reader || !query) throw new Error("No index");
      expect(
        reader.search(query, { root: "", scope: { type: "all" } }, 10, 0).hits,
      ).toMatchObject([{ path: "notes.md" }]);
      reader.close();
    } finally {
      worker.terminate();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("contentIndexDelayMs", () => {
  const previous = process.env.NIMBUS_CONTENT_INDEX_DELAY_MS;
  afterEach(() => {
    if (previous === undefined)
      delete process.env.NIMBUS_CONTENT_INDEX_DELAY_MS;
    else process.env.NIMBUS_CONTENT_INDEX_DELAY_MS = previous;
  });

  it("reads the delay from the environment, and uses the default for other values", () => {
    for (const [value, expected] of [
      [undefined, 15_000],
      ["0", 0],
      ["2500", 2500],
      ["", 15_000],
      ["-1", 15_000],
      ["1.5", 15_000],
      ["soon", 15_000],
      ["3600001", 15_000],
    ] as const) {
      if (value === undefined) delete process.env.NIMBUS_CONTENT_INDEX_DELAY_MS;
      else process.env.NIMBUS_CONTENT_INDEX_DELAY_MS = value;
      expect(contentIndexDelayMs()).toBe(expected);
    }
  });
});
