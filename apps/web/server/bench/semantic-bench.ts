/**
 * Search by meaning benchmark, in two parts:
 *
 * 1. Embedding: generates a drive of text files and runs the real indexer worker on it, which
 *    reads them and embeds their text in its bounded, low-priority process. Reports passages
 *    embedded per second, the embedding process's peak memory, and the server thread's
 *    event-loop stalls while it embeds.
 * 2. Searching: fills a content index and a vector store with `--chunks` passages (synthetic
 *    unit vectors, ten passages a file), then times fused searches (words and meaning) for the
 *    whole drive and for a tenth of it, the vector store's size, and embedding a search's words.
 *
 *   bun run bench:semantic --dir=/var/tmp/nimbus-semantic-bench [--files=2000] [--chunks=300000] [--keep]
 *
 * It needs sqlite-vec and the model (scripts/semantic-assets.sh). The directory is created, and
 * deleted afterwards unless --keep. Run it inside a memory cap, as every heavy run on this
 * machine:
 *   systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0 -p CPUQuota=600% -- bun ...
 */
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ContentIndex,
  CRAWLED_KEY,
  type ContentWrite,
} from "@nimbus/api/content-index";
import { ContentQuery } from "@nimbus/api/content-query";
import { ContentSearch } from "@nimbus/api/content-search";
import { ContentVectors, type VectorWrite } from "@nimbus/api/content-vectors";
import type { SearchScope } from "@nimbus/api/search-index";
import { SemanticAssets } from "@nimbus/api/semantic-assets";
import { DIMENSIONS } from "../content-embed-protocol";
import { ContentEmbedder } from "../content-embedder";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "../content-index-protocol";
import { SyntheticText } from "./synthetic-text";

const { values: options } = parseArgs({
  options: {
    dir: { type: "string" },
    files: { type: "string", default: "2000" },
    chunks: { type: "string", default: "300000" },
    keep: { type: "boolean", default: false },
  },
});
if (!options.dir) {
  console.error(
    "Usage: semantic-bench.ts --dir=<new directory> [--files=N] [--chunks=N] [--keep]",
  );
  process.exit(2);
}
const extension = SemanticAssets.sqliteVec();
const model = SemanticAssets.model();
if (!extension || !model) {
  console.error(
    `No sqlite-vec or model in ${SemanticAssets.dir()}: run scripts/semantic-assets.sh first.`,
  );
  process.exit(2);
}
const directory = path.resolve(options.dir);
const fileCount = Number(options.files);
const chunkCount = Number(options.chunks);
const vectorModel = ContentEmbedder.vectorModel(model);
const { random, vocabulary, word, text } = SyntheticText.create();

const round = (value: number, digits = 1) =>
  Math.round(value * 10 ** digits) / 10 ** digits;
const percentile = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * share))
  ] ?? 0;
const size = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** Peak resident memory, in MB, of this process's embedding processes so far. */
function embedderRss() {
  let peak = 0;
  for (const task of readdirSync("/proc/self/task"))
    for (const child of readFileSync(`/proc/self/task/${task}/children`, "utf8")
      .split(" ")
      .filter(Boolean)) {
      try {
        if (
          !readFileSync(`/proc/${child}/cmdline`, "utf8").includes(
            "content-embed.child",
          )
        )
          continue;
        const status = readFileSync(`/proc/${child}/status`, "utf8");
        peak = Math.max(
          peak,
          Number(/VmHWM:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024,
        );
      } catch {
        // Gone meanwhile.
      }
    }
  return peak;
}

rmSync(directory, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });

// Part 1: the indexer worker reads and embeds a generated drive.
const root = path.join(directory, "data");
for (let index = 0; index < fileCount; index++) {
  const folder = path.join(root, `Team ${index % 50}`);
  if (index < 50) mkdirSync(folder, { recursive: true });
  // About 1.5 KB to 12 KB: one to a dozen passages.
  writeFileSync(
    path.join(folder, `note-${index}.md`),
    text(Math.round(Math.exp(7.3 + random() * 2.1))),
  );
}
const lags: number[] = [];
let measuring = false;
let last = performance.now();
const lagTimer = setInterval(() => {
  const now = performance.now();
  if (measuring) lags.push(Math.max(0, now - last - 10));
  last = now;
}, 10);
let childPeak = 0;
const memoryTimer = setInterval(() => {
  childPeak = Math.max(childPeak, embedderRss());
}, 250);
const worker = new Worker(
  new URL("../content-index.worker.ts", import.meta.url),
  {
    type: "module",
  },
);
const post = (message: ContentIndexInbound) => worker.postMessage(message);
const crawled = Promise.withResolvers<void>();
const embedded = Promise.withResolvers<{
  files: number;
  chunks: number;
  elapsedMs: number;
}>();
worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
  const message = event.data;
  if (message.type === "crawled") crawled.resolve();
  else if (message.type === "embedded") embedded.resolve(message.report);
  else if (message.type !== "stopped") console.error(message);
};
const indexDir = path.join(directory, "index");
mkdirSync(indexDir);
post({
  type: "start",
  root,
  database: path.join(indexDir, "content-index.db"),
  vectors: path.join(indexDir, "content-vectors.db"),
});
await crawled.promise;
measuring = true;
const report = await embedded.promise;
measuring = false;
clearInterval(lagTimer);
clearInterval(memoryTimer);
const stopped = Promise.withResolvers<void>();
worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
  if (event.data.type === "stopped") stopped.resolve();
};
post({ type: "stop" });
await stopped.promise;
worker.terminate();
console.error(
  `Embedded ${report.files} files, ${report.chunks} passages, in ${round(report.elapsedMs / 1000)} s.`,
);

// Part 2: fused searches over `chunkCount` passages.
const searchDir = path.join(directory, "search");
mkdirSync(searchDir);
const paths = {
  file: path.join(searchDir, "content-vectors.db"),
  contentIndex: path.join(searchDir, "content-index.db"),
  extension,
};
const content = ContentIndex.openWriter(paths.contentIndex);
const vectors = ContentVectors.openWriter(paths, vectorModel);
const unit = (vector: Float32Array) => {
  let length = 0;
  for (const value of vector) length += value * value;
  length = Math.sqrt(length) || 1;
  for (let i = 0; i < vector.length; i++) vector[i] = (vector[i] ?? 0) / length;
  return vector;
};
const gaussian = () =>
  Math.sqrt(-2 * Math.log(random() || 1e-12)) *
  Math.cos(2 * Math.PI * random());
const randomVector = () =>
  unit(Float32Array.from({ length: DIMENSIONS }, gaussian));
const PER_FILE = 10;
const docs = Math.ceil(chunkCount / PER_FILE);
const fillStarted = performance.now();
const kept: Float32Array[] = [];
for (let first = 0; first < docs; first += 1000) {
  const batch: ContentWrite[] = [];
  for (let index = first; index < Math.min(docs, first + 1000); index++) {
    const body = text(2500);
    batch.push({
      path: `Team ${index % 50}/Project ${Math.floor(index / 50) % 20}/note-${index}.md`,
      dev: 1,
      ino: index + 1,
      size: body.length,
      mtimeMs: 1,
      extractor: 1,
      state: "text",
      text: body,
    });
  }
  content.write(batch);
  const writes: VectorWrite[] = vectors.pending(batch.length).map((doc) => ({
    doc,
    type: "chunks",
    chunks: Array.from({ length: PER_FILE }, (_, at) => {
      const vector = randomVector();
      if (kept.length < 200 && random() < 0.01) kept.push(vector);
      return { start: at * 250, end: at * 250 + 250, vector };
    }),
  }));
  vectors.write(writes);
}
content.setMeta(CRAWLED_KEY, "1");
content.optimize();
vectors.close();
content.close();
const fillMs = performance.now() - fillStarted;

const reader = ContentIndex.openReader(paths.contentIndex);
const vectorReader = ContentVectors.openReader(paths, vectorModel);
if (!reader || !vectorReader) throw new Error("The stores were not written.");
const all: SearchScope = { type: "all" };
const tenth: SearchScope = {
  type: "grants",
  paths: ["Team 1", "Team 2", "Team 3", "Team 4", "Team 5"],
};
/** A search near a stored passage, so some passages are near enough to count. */
const queryVector = (index: number) => {
  const near = kept[index % kept.length] ?? randomVector();
  const noise = randomVector();
  return unit(near.map((value, at) => value + 0.8 * (noise[at] ?? 0)));
};
// Words from the middle of the vocabulary: found in some files, not in most.
const queryWords = () =>
  `${vocabulary[200 + Math.floor(random() * 2000)]} ${vocabulary[200 + Math.floor(random() * 2000)]} ${word()}`;

function time(scope: SearchScope, runs: number) {
  const times: number[] = [];
  const nearTimes: number[] = [];
  const wordTimes: number[] = [];
  const meaningHits: number[] = [];
  const filter = { root: "", scope };
  for (let run = 0; run < runs + 5; run++) {
    const typed = queryWords();
    const query = ContentQuery.parse(`${typed} `);
    if (!query || !vectorReader || !reader) continue;
    const vector = queryVector(run);
    let started = performance.now();
    const answer = ContentSearch.answer(
      reader,
      { query, text: typed, filter, limit: 50, offset: 0 },
      { vectors: vectorReader, vector },
    );
    const elapsed = performance.now() - started;
    // Its parts alone: the nearest passages, and files with any of the words.
    started = performance.now();
    vectorReader.nearest(vector, filter, 100);
    const near = performance.now() - started;
    started = performance.now();
    reader.search(query, filter, 150, 0, "any");
    const words = performance.now() - started;
    // The first few warm the page cache.
    if (run >= 5) {
      times.push(elapsed);
      nearTimes.push(near);
      wordTimes.push(words);
      meaningHits.push(
        answer.hits.filter((hit) => hit.match.type !== "words").length,
      );
    }
  }
  const spread = (values: number[]) => ({
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, 0.95)),
  });
  return {
    ...spread(times),
    nearest: spread(nearTimes),
    words: spread(wordTimes),
    meaningHits: round(percentile(meaningHits, 0.5), 0),
  };
}
const whole = time(all, 60);
const scoped = time(tenth, 60);

const embedder = ContentEmbedder.create({
  model,
  threads: 1,
  priority: "normal",
});
const embedTimes: number[] = [];
for (let run = 0; run < 65; run++) {
  const typed = `${word()} ${word()} report for the ${word()}`;
  const started = performance.now();
  const result = await embedder.query(typed, 30_000);
  if (result.type !== "done") throw new Error(result.message);
  if (run >= 5) embedTimes.push(performance.now() - started);
}
embedder.close();
reader.close();
vectorReader.close();

const result = {
  embedding: {
    files: report.files,
    passages: report.chunks,
    seconds: round(report.elapsedMs / 1000),
    passagesPerSecond: round(report.chunks / (report.elapsedMs / 1000)),
    childPeakRssMb: round(childPeak),
    eventLoopLagMs: {
      p50: round(percentile(lags, 0.5)),
      p99: round(percentile(lags, 0.99)),
      max: round(Math.max(0, ...lags)),
      over50: lags.filter((lag) => lag > 50).length,
    },
  },
  search: {
    passages: docs * PER_FILE,
    fillSeconds: round(fillMs / 1000),
    vectorStoreMb: round(
      (size(paths.file) + size(`${paths.file}-wal`)) / 1024 ** 2,
    ),
    contentIndexMb: round(
      (size(paths.contentIndex) + size(`${paths.contentIndex}-wal`)) /
        1024 ** 2,
    ),
    fusedMs: { wholeDrive: whole, tenth: scoped },
    queryEmbeddingMs: {
      p50: round(percentile(embedTimes, 0.5)),
      p95: round(percentile(embedTimes, 0.95)),
    },
  },
};
console.info(JSON.stringify(result, null, 2));
if (!options.keep) rmSync(directory, { recursive: true, force: true });
