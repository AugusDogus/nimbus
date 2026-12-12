import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContentIndex } from "@nimbus/api/content-index";
import { ContentQuery } from "@nimbus/api/content-query";
import { ContentVectors } from "@nimbus/api/content-vectors";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import {
  contentIndexDelayMs,
  createContentIndexBridge,
  type ContentIndexPort,
} from "./content-index-bridge";
import { ContentEmbedder } from "./content-embedder";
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
  const disposed: number[] = [];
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
    vectors: () => "/config/content-vectors.db",
    delayMs: 1000,
    restartMs: 5000,
    log: {
      info: (line) => logged.push(line),
      error: (line) => logged.push(line),
    },
    setTimeout: (run, ms) => {
      timers.push({ run, ms });
      return { [Symbol.dispose]: () => disposed.push(ms) };
    },
    setInterval: (run, ms) => {
      intervals.push({ run, ms });
      return { [Symbol.dispose]: () => disposed.push(ms) };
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
    disposed,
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
      {
        type: "start",
        root: "/data",
        database: "/config/content-index.db",
        vectors: "/config/content-vectors.db",
      },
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

  it("starts a failed worker again later, and stops for good when asked", async () => {
    const { bridge, posted, ports, timers, logged } = harness();
    bridge.start();
    timers[0]?.run();
    ports[0]?.onerror?.(new ErrorEvent("error", { message: "boom" }));
    expect(logged[0]).toContain("boom");
    expect(timers[1]?.ms).toBe(5000);
    timers[1]?.run();
    expect(posted).toHaveLength(2);
    const stopped = bridge.stop();
    expect(posted[1]?.at(-1)).toEqual({ type: "stop" });
    bridge.changed("/data/after.txt");
    ports[1]?.onmessage?.(
      new MessageEvent("message", { data: { type: "stopped" } }),
    );
    await stopped;
    expect(posted[1]?.at(-1)).toEqual({ type: "stop" });
  });

  it("cancels deferred startup, restarts and lag checks on drain", async () => {
    const early = harness();
    early.bridge.start();
    await early.bridge.stop();
    expect(early.disposed).toEqual([1000]);
    early.timers[0]?.run();
    expect(early.intervals).toHaveLength(0);
    const { bridge, timers, ports, disposed, posted } = harness();
    bridge.start();
    timers[0]?.run();
    const fail = ports[0]?.onerror;
    fail?.(new ErrorEvent("error", { message: "boom" }));
    await bridge.stop();
    await bridge.stop();
    expect(disposed.sort()).toEqual([100, 5000]);
    fail?.(new ErrorEvent("error", { message: "late" }));
    timers[1]?.run();
    expect(timers).toHaveLength(2);
    expect(posted).toHaveLength(1);
    expect(ports[0]?.onmessage).toBeNull();
  });

  it("retains the worker until its stop acknowledgement and never restarts on drain", async () => {
    const { bridge, timers, ports } = harness();
    bridge.start();
    timers[0]?.run();
    const stopped = bridge.stop();
    expect(bridge.stop()).toBe(stopped);
    let finished = false;
    const drained = stopped.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    const port = ports[0];
    expect(port?.onmessage).toBeFunction();
    port?.onmessage?.(
      new MessageEvent("message", { data: { type: "stopped" } }),
    );
    expect(port?.onmessage).toBeNull();
    await drained;
    expect(finished).toBe(true);
    expect(port?.onerror).toBeNull();
    expect(timers).toHaveLength(1);
  });

  it("finishes draining when the worker crashes instead of acknowledging stop", async () => {
    const { bridge, timers, ports, logged } = harness();
    bridge.start();
    timers[0]?.run();
    const stopped = bridge.stop();
    ports[0]?.onerror?.(new ErrorEvent("error", { message: "lost worker" }));
    await stopped;
    expect(logged[0]).toContain("lost worker");
    expect(timers).toHaveLength(1);
  });

  it("reports a final flush failure without restarting a draining worker", async () => {
    const { bridge, timers, ports, logged } = harness();
    bridge.start();
    timers[0]?.run();
    const stopped = bridge.stop();
    const port = ports[0];
    port?.onmessage?.(
      new MessageEvent("message", {
        data: { type: "failed", message: "flush failed" },
      }),
    );
    expect(logged[0]).toContain("flush failed");
    expect(port?.onmessage).toBeFunction();
    port?.onmessage?.(
      new MessageEvent("message", { data: { type: "stopped" } }),
    );
    await stopped;
    expect(port?.onmessage).toBeNull();
    expect(timers).toHaveLength(1);
  });

  it("logs what search by meaning did, and why it is off", () => {
    const { bridge, ports, timers, logged } = harness();
    bridge.start();
    timers[0]?.run();
    const tell = (data: ContentIndexOutbound) =>
      ports[0]?.onmessage?.(new MessageEvent("message", { data }));
    tell({
      type: "embedded",
      report: { files: 12, chunks: 30, elapsedMs: 500 },
    });
    tell({ type: "embedding-failed", message: "it broke" });
    tell({ type: "meaning-off", reason: "no model here" });
    expect(logged).toEqual([
      "Nimbus embedded the text of 12 files in 500 ms for search by meaning; it holds 30 passages.",
      "Nimbus could not update search by meaning: it broke. Search inside files still finds files by their words.",
      "Search inside files matches words only: no model here.",
    ]);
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
      worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
        if (event.data.type === "crawled") crawled.resolve(event.data);
      };
      worker.postMessage({
        type: "start",
        root,
        database,
        vectors: path.join(directory, "content-vectors.db"),
      });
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

const extension = SemanticAssets.sqliteVec();
const model = SemanticAssets.model();

describe.skipIf(extension === null || model === null)(
  "content index worker with search by meaning (run scripts/semantic-assets.sh)",
  () => {
    it("embeds what it reads into the vector store, nearest to a search that means the same", async () => {
      if (!extension || !model) return;
      const directory = mkdtempSync(path.join(tmpdir(), "nimbus-meaning-"));
      const root = path.join(directory, "data");
      mkdirSync(root);
      writeFileSync(
        path.join(root, "notes.md"),
        "The rent is due on the first of the month.",
      );
      writeFileSync(
        path.join(root, "recipe.md"),
        "Whisk two eggs with flour and milk for pancakes.",
      );
      const database = path.join(directory, "content-index.db");
      const vectors = path.join(directory, "content-vectors.db");
      const worker = new Worker(
        new URL("./content-index.worker.ts", import.meta.url),
        { type: "module" },
      );
      const embedder = ContentEmbedder.create({
        model,
        threads: 1,
        priority: "normal",
      });
      try {
        const embedded = Promise.withResolvers<ContentIndexOutbound>();
        worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
          if (event.data.type === "embedded") embedded.resolve(event.data);
        };
        worker.postMessage({ type: "start", root, database, vectors });
        expect(await embedded.promise).toMatchObject({
          type: "embedded",
          report: { files: 2, chunks: 2 },
        });
        const stopped = Promise.withResolvers<ContentIndexOutbound>();
        worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
          if (event.data.type === "stopped") stopped.resolve(event.data);
        };
        worker.postMessage({ type: "stop" });
        await stopped.promise;
        const query = await embedder.query("paying for the flat", 60_000);
        if (query.type !== "done") throw new Error(query.message);
        const reader = ContentVectors.openReader(
          { file: vectors, contentIndex: database, extension },
          ContentEmbedder.vectorModel(model),
        );
        if (!reader) throw new Error("No vector store");
        const found = reader.nearest(
          query.value,
          { root: "", scope: { type: "all" } },
          2,
        );
        reader.close();
        expect(found.map((hit) => hit.path)).toEqual(["notes.md", "recipe.md"]);
      } finally {
        embedder.close();
        worker.terminate();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120_000);
  },
);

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
