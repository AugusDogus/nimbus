import { describe, expect, it } from "bun:test";
import type { VectorDoc, VectorWrite } from "@nimbus/api/content-vectors";
import {
  ContentEmbedder,
  type Embedded,
  type EmbeddedPassages,
} from "./content-embedder";
import {
  createVectorIndexer,
  type EmbedReport,
  type VectorIndexerOptions,
} from "./content-vector-indexer";

const doc = (id: number): VectorDoc => ({
  id,
  path: `file-${id}.txt`,
  dev: 1,
  ino: id,
  size: 10,
  mtimeMs: 1000,
  extractor: 1,
});

/** A store of `count` files, each pending until written, and what was written. */
function store(count: number) {
  const pending = new Map(
    Array.from({ length: count }, (_, n) => [n + 1, doc(n + 1)]),
  );
  const written: VectorWrite[] = [];
  let pruned = 0;
  return {
    written,
    pruned: () => pruned,
    vectors: {
      pending: (limit: number) => [...pending.values()].slice(0, limit),
      write: (entries: readonly VectorWrite[]) => {
        for (const entry of entries) {
          pending.delete(entry.doc.id);
          written.push(entry);
        }
      },
      prune: () => {
        pruned++;
        return 0;
      },
      chunks: () =>
        written.reduce(
          (sum, entry) =>
            sum + (entry.type === "chunks" ? entry.chunks.length : 0),
          0,
        ),
    },
  };
}

const passages = (ids: number[]): Embedded<EmbeddedPassages[]> => ({
  type: "done",
  value: ids.map((id) => ({
    id,
    chunks: [{ start: 0, end: 4, vector: new Float32Array([id]) }],
  })),
});

const until = async (check: () => boolean) => {
  for (let tries = 0; tries < 200 && !check(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
};

function indexer(
  count: number,
  embed: (ids: number[]) => Promise<Embedded<EmbeddedPassages[]>>,
  options: Partial<VectorIndexerOptions> = {},
) {
  const { vectors, written, pruned } = store(count);
  const requests: number[][] = [];
  const reports: EmbedReport[] = [];
  const failures: string[] = [];
  const created = createVectorIndexer({
    content: { text: (id) => `text of ${id}` },
    vectors,
    embedder: {
      documents: (texts) => {
        const ids = texts.map((each) => each.id);
        requests.push(ids);
        return embed(ids);
      },
    },
    report: (report) => reports.push(report),
    failed: (message) => failures.push(message),
    ...options,
  });
  return { created, written, pruned, requests, reports, failures };
}

describe("createVectorIndexer", () => {
  it("embeds every pending file a request at a time, then reports and forgets what is gone", async () => {
    const run = indexer(5, async (ids) => passages(ids), {
      batchDocs: 4,
      batchChars: 20,
    });
    run.created.start();
    try {
      await until(() => run.reports.length === 1);
      // Each text is 9 or 10 characters: two fit in a request of 20.
      expect(run.requests).toEqual([[1, 2], [3, 4], [5]]);
      expect(run.written.map((entry) => entry.doc.id)).toEqual([1, 2, 3, 4, 5]);
      expect(run.written[0]).toMatchObject({
        type: "chunks",
        chunks: [{ start: 0, end: 4 }],
      });
      expect(run.reports[0]).toMatchObject({ files: 5, chunks: 5 });
      expect(run.pruned()).toBeGreaterThan(0);
    } finally {
      await run.created.stop();
    }
  });

  it("keeps the whole batch pending when the embedding process cannot start", async () => {
    const unavailable = ContentEmbedder.create({
      model: { onnx: "unused", vocab: "unused", id: "test" },
      threads: 1,
      priority: "normal",
      script: "invalid\0path",
    });
    let available = false;
    const run = indexer(2, async (ids) =>
      available
        ? passages(ids)
        : unavailable.documents(
            ids.map((id) => ({ id, text: "test" })),
            1000,
          ),
    );
    run.created.start();
    try {
      await until(() => run.failures.length > 0);
      expect(run.written).toEqual([]);
      available = true;
      run.created.nudge();
      await until(() => run.reports.length === 1);
      expect(run.requests).toEqual([
        [1, 2],
        [1, 2],
      ]);
      expect(run.written.map((entry) => entry.type)).toEqual([
        "chunks",
        "chunks",
      ]);
    } finally {
      unavailable.close();
      await run.created.stop();
    }
  });

  it("tries a failed request a file at a time, and keeps a file that fails alone as failed", async () => {
    const run = indexer(3, async (ids) =>
      ids.includes(2) ? { type: "failed", message: "bad text" } : passages(ids),
    );
    run.created.start();
    try {
      await until(() => run.reports.length === 1);
      // Request 0 is the known text that shows the embedder works.
      expect(run.requests).toEqual([[1, 2, 3], [1], [2], [0], [3]]);
      expect(run.written.map((entry) => [entry.doc.id, entry.type])).toEqual([
        [1, "chunks"],
        [2, "failed"],
        [3, "chunks"],
      ]);
      expect(run.failures).toEqual([]);
    } finally {
      await run.created.stop();
    }
  });

  it("keeps every file pending while the embedder is broken, and embeds them once it recovers", async () => {
    let broken = true;
    const run = indexer(4, async (ids) =>
      broken ? { type: "timeout", message: "too slow" } : passages(ids),
    );
    run.created.start();
    try {
      await until(() => run.failures.length === 1);
      expect(run.failures[0]).toContain("file-1.txt");
      expect(run.failures[0]).toContain("too slow");
      expect(run.written).toEqual([]);
      broken = false;
      run.created.nudge();
      await until(() => run.reports.length === 1);
      expect(run.written.map((entry) => [entry.doc.id, entry.type])).toEqual([
        [1, "chunks"],
        [2, "chunks"],
        [3, "chunks"],
        [4, "chunks"],
      ]);
    } finally {
      await run.created.stop();
    }
  });

  it("gets past several bad files in a row while the embedder works", async () => {
    const run = indexer(5, async (ids) =>
      ids.some((id) => id >= 1 && id <= 4)
        ? { type: "failed", message: "bad text" }
        : passages(ids),
    );
    run.created.start();
    try {
      await until(() => run.reports.length === 1);
      expect(run.written.map((entry) => [entry.doc.id, entry.type])).toEqual([
        [1, "failed"],
        [2, "failed"],
        [3, "failed"],
        [4, "failed"],
        [5, "chunks"],
      ]);
      expect(run.failures).toEqual([]);
    } finally {
      await run.created.stop();
    }
  });

  it("embeds nothing new while paused", async () => {
    const run = indexer(2, async (ids) => passages(ids));
    run.created.pause(150);
    run.created.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(run.requests).toEqual([]);
      await until(() => run.written.length === 2);
    } finally {
      await run.created.stop();
    }
  });

  it("drains without entering a new idle wait when stopped at startup", async () => {
    const run = indexer(0, async (ids) => passages(ids));
    run.created.start();
    await run.created.stop();
    expect(run.requests).toEqual([]);
  });

  it("stores nothing for a request that stopping ended", async () => {
    const answer = Promise.withResolvers<Embedded<EmbeddedPassages[]>>();
    const run = indexer(1, () => answer.promise);
    run.created.start();
    await until(() => run.requests.length === 1);
    const stopping = run.created.stop();
    answer.resolve({ type: "failed", message: "process ended" });
    await stopping;
    expect(run.written).toEqual([]);
  });
});
