import { describe, expect, it } from "bun:test";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContentIndex, CRAWLED_KEY } from "@nimbus/api/content-index";
import { ContentVectors } from "@nimbus/api/content-vectors";
import type { SearchRequest } from "@nimbus/api/search-index";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import { ContentEmbedder } from "./content-embedder";
import { createSearchBridge, type SearchWorkerPort } from "./search-bridge";
import type { SearchInbound, SearchOutbound } from "./search-protocol";

/** A search worker that records what it is sent and answers only when told. */
function fakeWorker() {
  const sent: SearchInbound[] = [];
  let terminated = 0;
  const port: SearchWorkerPort = {
    postMessage: (message) => sent.push(message),
    terminate: () => {
      terminated++;
    },
    onmessage: null,
    onerror: null,
  };
  return {
    port,
    sent,
    get terminated() {
      return terminated;
    },
    searches: () =>
      sent.flatMap((message) => (message.type === "search" ? [message] : [])),
    cancels: () =>
      sent.flatMap((message) =>
        message.type === "cancel" ? [message.id] : [],
      ),
    answer(message: SearchOutbound) {
      port.onmessage?.(new MessageEvent("message", { data: message }));
    },
  };
}

const request: SearchRequest = {
  query: "notes",
  root: "",
  limit: 10,
  scope: { type: "all" },
};
const answer = {
  hits: [],
  truncated: false,
  total: 0,
  next: null,
  restarted: false,
  terms: [],
  split: [],
  complete: true,
};

function bridge(options: Partial<Parameters<typeof createSearchBridge>[0]>) {
  const workers: ReturnType<typeof fakeWorker>[] = [];
  const created = createSearchBridge({
    spawn: () => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker.port;
    },
    root: () => "/data",
    contentIndex: () => "/config/content-index.db",
    contentVectors: () => "/config/content-vectors.db",
    ...options,
  });
  return { ...created, workers };
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof Error && "code" in error ? error.code : error;
  }
};

describe("search bridge", () => {
  it("tells the worker to drop a search once its caller has stopped waiting", async () => {
    const { service, workers } = bridge({ queryTimeoutMs: 5 });
    const pending = service.search(request, { caller: "a" });
    expect(await code(pending)).toBe("TIMEOUT");
    const [worker] = workers;
    const [sent] = worker?.searches() ?? [];
    expect(worker?.cancels()).toEqual([sent?.id]);
    // The worker stops it too, should it have started.
    expect(sent?.request.deadline).toBeNumber();
  });

  it("bounds each caller's searches in flight, without holding up anyone else", async () => {
    const { service, workers } = bridge({ perCaller: 2, total: 10 });
    const first = service.search(request, { caller: "a" });
    service.search(request, { caller: "a" }).catch(() => undefined);
    expect(await code(service.search(request, { caller: "a" }))).toBe(
      "TOO_MANY_REQUESTS",
    );
    const other = service.search(request, { caller: "b" });
    const worker = workers[0];
    const searches = worker?.searches() ?? [];
    expect(searches.map((message) => message.caller)).toEqual(["a", "a", "b"]);
    for (const message of searches)
      worker?.answer({ type: "result", id: message.id, answer });
    expect(await first).toEqual(answer);
    expect(await other).toEqual(answer);
    // Answered searches no longer count.
    const again = service.search(request, { caller: "a" });
    worker?.answer({
      type: "result",
      id: worker.searches().at(-1)?.id ?? 0,
      answer,
    });
    expect(await again).toEqual(answer);
  });

  it("bounds everyone's searches in flight together", async () => {
    const { service } = bridge({ perCaller: 5, total: 3 });
    for (const caller of ["a", "b", "c"])
      service.search(request, { caller }).catch(() => undefined);
    expect(await code(service.search(request, { caller: "d" }))).toBe(
      "TOO_MANY_REQUESTS",
    );
  });

  it("counts a cancelled search as no longer in flight", async () => {
    const { service, workers } = bridge({ perCaller: 1 });
    const controller = new AbortController();
    const first = service.search(request, {
      caller: "a",
      signal: controller.signal,
    });
    controller.abort();
    expect(await code(first)).toBe("CLIENT_CLOSED_REQUEST");
    expect(workers[0]?.cancels()).toHaveLength(1);
    const second = service.search(request, { caller: "a" });
    workers[0]?.answer({
      type: "result",
      id: workers[0].searches().at(-1)?.id ?? 0,
      answer,
    });
    expect(await second).toEqual(answer);
  });

  it("ends a worker that failed, fails what it held, and starts a fresh one", async () => {
    const { service, workers } = bridge({});
    const pending = service.search(request, { caller: "a" });
    workers[0]?.port.onerror?.(new ErrorEvent("error", { message: "boom" }));
    expect(await code(pending)).toBe("INTERNAL_SERVER_ERROR");
    expect(workers[0]?.terminated).toBe(1);
    service.search(request, { caller: "a" }).catch(() => undefined);
    expect(workers).toHaveLength(2);
    expect(workers[1]?.searches()).toHaveLength(1);
  });

  it("detaches abort listeners and releases each admission on response or shutdown", async () => {
    const { service, workers, stop } = bridge({ perCaller: 1 });
    const signal = new AbortController().signal;
    const first = service.search(request, { caller: "a", signal });
    const worker = workers[0];
    worker?.answer({
      type: "result",
      id: worker.searches()[0]?.id ?? 0,
      answer,
    });
    await first;
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    const second = service.search(request, { caller: "a", signal });
    stop();
    expect(await code(second)).toBe("SERVICE_UNAVAILABLE");
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(worker?.port.onmessage).toBeNull();
    expect(worker?.port.onerror).toBeNull();
    expect(await code(service.usage())).toBe("SERVICE_UNAVAILABLE");
  });

  it("ignores stale worker callbacks after a crash", async () => {
    const { service, workers, start, stop } = bridge({});
    start();
    const fail = workers[0]?.port.onerror;
    fail?.(new ErrorEvent("error", { message: "boom" }));
    start();
    fail?.(new ErrorEvent("error", { message: "stale" }));
    const usage = service.usage();
    expect(workers).toHaveLength(2);
    const current = workers[1];
    const id = current?.sent.find((message) => message.type === "usage")?.id;
    current?.answer({ type: "usage", id: id ?? 0, bytes: 123 });
    expect(await usage).toBe(123);
    stop();
  });

  it("releases the caller's slot if the worker cannot accept a request", async () => {
    const { service, workers, start, stop } = bridge({ perCaller: 1 });
    start();
    const worker = workers[0];
    if (!worker) throw new Error("Worker did not start");
    const send = worker.port.postMessage;
    let attempts = 0;
    worker.port.postMessage = () => {
      attempts++;
      throw new Error("closed");
    };
    expect(await code(service.search(request, { caller: "a" }))).toBe(
      "INTERNAL_SERVER_ERROR",
    );
    expect(attempts).toBe(1);
    worker.port.postMessage = send;
    const again = service.search(request, { caller: "a" });
    worker.answer({
      type: "result",
      id: worker.searches()[0]?.id ?? 0,
      answer,
    });
    expect(await again).toEqual(answer);
    stop();
  });

  it("keeps cancellation typed when the worker closes before it can receive cancel", async () => {
    const { service, workers, stop } = bridge({});
    const controller = new AbortController();
    const first = service.search(request, {
      caller: "a",
      signal: controller.signal,
    });
    const worker = workers[0];
    if (!worker) throw new Error("Worker did not start");
    worker.port.postMessage = () => {
      throw new Error("closed");
    };
    controller.abort();
    expect(await code(first)).toBe("CLIENT_CLOSED_REQUEST");
    stop();
  });

  it("does not cancel a reply already delivered when its caller aborts", async () => {
    const { service, workers, stop } = bridge({});
    const controller = new AbortController();
    const first = service.search(request, {
      caller: "a",
      signal: controller.signal,
    });
    const worker = workers[0];
    worker?.answer({
      type: "result",
      id: worker.searches()[0]?.id ?? 0,
      answer,
    });
    controller.abort();
    expect(await first).toEqual(answer);
    expect(worker?.cancels()).toEqual([]);
    stop();
  });

  it("limits how often one caller may search", async () => {
    const { service, workers } = bridge({
      perCaller: 100,
      rate: { limit: 3, windowMs: 60_000 },
    });
    for (let search = 0; search < 3; search++)
      service.search(request, { caller: "a" }).catch(() => undefined);
    expect(await code(service.search(request, { caller: "a" }))).toBe(
      "TOO_MANY_REQUESTS",
    );
    expect(workers[0]?.searches()).toHaveLength(3);
    service.search(request, { caller: "b" }).catch(() => undefined);
    expect(workers[0]?.searches()).toHaveLength(4);
  });
});

describe("unreadable folders", () => {
  it("passes the folders the index could not read on to its listener", () => {
    const heard: { path: string; code: string | null }[][] = [];
    const { start, workers } = bridge({
      unreadable: (folders) => heard.push(folders),
    });
    start();
    const folders = [{ path: "/data/other-app/wal", code: "EACCES" }];
    workers[0]?.answer({ type: "unreadable", folders });
    expect(heard).toEqual([folders]);
  });
});

describe("searches inside files", () => {
  const query = {
    words: [{ folded: "deposit", typed: "deposit" }],
    prefix: false,
  };
  const contentRequest = {
    query,
    text: "deposit",
    filter: { root: "", scope: { type: "all" as const } },
    limit: 10,
    offset: 0,
  };

  it("share each caller's bounds with name searches, and come back by id", async () => {
    const { service, contentService, workers } = bridge({ perCaller: 2 });
    service.search(request, { caller: "a" }).catch(() => undefined);
    const found = contentService.search(contentRequest, { caller: "a" });
    expect(
      await code(contentService.search(contentRequest, { caller: "a" })),
    ).toBe("TOO_MANY_REQUESTS");
    const worker = workers[0];
    const sent = worker?.sent.find((message) => message.type === "content");
    if (sent?.type !== "content") throw new Error("No content search sent");
    expect(sent.request.deadline).toBeNumber();
    const answer = {
      hits: [{ id: 1, path: "a.txt", match: { type: "words" as const } }],
      total: 1,
      complete: true,
      ranking: "words" as const,
    };
    worker?.answer({ type: "content", id: sent.id, answer });
    expect(await found).toEqual(answer);
  });

  it("asks for snippets of the hits given, and none for no hits", async () => {
    const { contentService, workers } = bridge({});
    expect(await contentService.snippets(query, [])).toEqual([]);
    const hit = { id: 1, path: "a.txt", match: { type: "words" as const } };
    const snippets = contentService.snippets(query, [hit]);
    const sent = workers[0]?.sent.find(
      (message) => message.type === "snippets",
    );
    if (sent?.type !== "snippets") throw new Error("No snippets asked for");
    expect(sent.hits).toEqual([hit]);
    workers[0]?.answer({
      type: "snippets",
      id: sent.id,
      snippets: [{ text: "deposit", ranges: [[0, 7]] }],
    });
    expect(await snippets).toEqual([{ text: "deposit", ranges: [[0, 7]] }]);
  });
});

describe("search worker", () => {
  it("answers searches inside files from the content index, once it exists", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nimbus-search-worker-"));
    const root = path.join(directory, "data");
    mkdirSync(root);
    const contentIndex = path.join(directory, "content-index.db");
    const worker = new Worker(new URL("./search.worker.ts", import.meta.url), {
      type: "module",
    });
    const replies = new Map<number, PromiseWithResolvers<SearchOutbound>>();
    worker.onmessage = (event: MessageEvent<SearchOutbound>) => {
      const message = event.data;
      if ("id" in message) replies.get(message.id)?.resolve(message);
    };
    const ask = (message: SearchInbound & { id: number }) => {
      const reply = Promise.withResolvers<SearchOutbound>();
      replies.set(message.id, reply);
      worker.postMessage(message);
      return reply.promise;
    };
    const contentRequest = {
      query: {
        words: [{ folded: "deposit", typed: "deposit" }],
        prefix: false,
      },
      text: "deposit",
      filter: { root: "", scope: { type: "all" as const } },
      limit: 10,
      offset: 0,
      deadline: Date.now() + 60_000,
    };
    try {
      worker.postMessage({
        type: "start",
        root,
        contentIndex,
        contentVectors: path.join(directory, "content-vectors.db"),
      });
      expect(
        await ask({
          type: "content",
          id: 1,
          caller: "a",
          request: contentRequest,
        }),
      ).toEqual({
        type: "content",
        id: 1,
        answer: { hits: [], total: 0, complete: false, ranking: "words" },
      });
      const writer = ContentIndex.openWriter(contentIndex);
      writer.write([
        {
          path: "plan.txt",
          dev: 1,
          ino: 1,
          size: 1,
          mtimeMs: 1,
          extractor: 1,
          state: "text",
          text: "Deposit due Friday",
        },
      ]);
      writer.setMeta(CRAWLED_KEY, "1");
      writer.close();
      const found = await ask({
        type: "content",
        id: 2,
        caller: "a",
        request: { ...contentRequest, deadline: Date.now() + 60_000 },
      });
      if (found.type !== "content") throw new Error("No answer");
      expect(found.answer).toMatchObject({ total: 1, complete: true });
      expect(
        await ask({
          type: "snippets",
          id: 3,
          query: contentRequest.query,
          hits: found.answer.hits,
        }),
      ).toEqual({
        type: "snippets",
        id: 3,
        snippets: [{ text: "Deposit due Friday", ranges: [[0, 7]] }],
      });
    } finally {
      worker.terminate();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const extension = SemanticAssets.sqliteVec();
const model = SemanticAssets.model();

describe.skipIf(extension === null || model === null)(
  "search worker with search by meaning (run scripts/semantic-assets.sh)",
  () => {
    it("embeds a search and fuses files found by meaning with files found by words", async () => {
      if (!extension || !model) return;
      const directory = mkdtempSync(path.join(tmpdir(), "nimbus-meaning-"));
      const contentIndex = path.join(directory, "content-index.db");
      const contentVectors = path.join(directory, "content-vectors.db");
      const texts = {
        "puppy.txt": "Kibble and treats for the puppy, bought weekly.",
        "recipe.txt": "Whisk two eggs with flour and milk for pancakes.",
        "walker.txt": "Receipts for Sam's dog walker.",
      };
      const writer = ContentIndex.openWriter(contentIndex);
      writer.write(
        Object.entries(texts).map(([file, text], index) => ({
          path: file,
          dev: 1,
          ino: index + 1,
          size: text.length,
          mtimeMs: 1,
          extractor: 1,
          state: "text" as const,
          text,
        })),
      );
      writer.setMeta(CRAWLED_KEY, "1");
      const vectors = ContentVectors.openWriter(
        { file: contentVectors, contentIndex, extension },
        ContentEmbedder.vectorModel(model),
      );
      const embedder = ContentEmbedder.create({
        model,
        threads: 1,
        priority: "normal",
      });
      const pending = vectors.pending(10);
      const embedded = await embedder.documents(
        pending.map((doc) => ({ id: doc.id, text: writer.text(doc.id) ?? "" })),
        60_000,
      );
      embedder.close();
      if (embedded.type !== "done") throw new Error(embedded.message);
      vectors.write(
        pending.map((doc, index) => ({
          doc,
          type: "chunks" as const,
          chunks: embedded.value[index]?.chunks ?? [],
        })),
      );
      vectors.close();
      writer.close();
      const worker = new Worker(
        new URL("./search.worker.ts", import.meta.url),
        { type: "module" },
      );
      const replies = new Map<number, PromiseWithResolvers<SearchOutbound>>();
      worker.onmessage = (event: MessageEvent<SearchOutbound>) => {
        const message = event.data;
        if ("id" in message) replies.get(message.id)?.resolve(message);
      };
      const ask = (message: SearchInbound & { id: number }) => {
        const reply = Promise.withResolvers<SearchOutbound>();
        replies.set(message.id, reply);
        worker.postMessage(message);
        return reply.promise;
      };
      const query = {
        words: [
          { folded: "dog", typed: "dog" },
          { folded: "food", typed: "food" },
        ],
        prefix: false,
      };
      const request = {
        query,
        text: "dog food",
        filter: { root: "", scope: { type: "all" as const } },
        limit: 10,
        offset: 0,
        deadline: Date.now() + 60_000,
      };
      try {
        worker.postMessage({
          type: "start",
          root: directory,
          contentIndex,
          contentVectors,
        });
        // The first search may start the embedding process; ask until its vector is in.
        let found: SearchOutbound | null = null;
        for (let id = 1; id <= 20; id++) {
          found = await ask({ type: "content", id, caller: "a", request });
          if (
            found.type === "content" &&
            found.answer.hits.some((hit) => hit.match.type !== "words")
          )
            break;
        }
        if (found?.type !== "content") throw new Error("No answer");
        // The walker's file has a word and means it; the puppy's only means it; the recipe
        // neither has the words nor means them.
        expect(found.answer).toEqual({
          hits: [
            {
              id: 3,
              path: "walker.txt",
              match: {
                type: "both",
                passage: { start: 0, end: texts["walker.txt"].length },
              },
            },
            {
              id: 1,
              path: "puppy.txt",
              match: {
                type: "meaning",
                passage: { start: 0, end: texts["puppy.txt"].length },
              },
            },
          ],
          total: 2,
          complete: true,
          ranking: "fused",
        });
        expect(
          await ask({
            type: "snippets",
            id: 100,
            query,
            hits: found.answer.hits,
          }),
        ).toEqual({
          type: "snippets",
          id: 100,
          snippets: [
            { text: texts["walker.txt"], ranges: [[19, 22]] },
            { text: texts["puppy.txt"], ranges: [] },
          ],
        });
      } finally {
        worker.terminate();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120_000);
  },
);
