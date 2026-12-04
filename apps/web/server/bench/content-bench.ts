/**
 * Content search benchmark: generates a drive of text files, Word documents and spreadsheets,
 * crawls it with the real indexer worker (its read rate limit, batches and extraction
 * processes included), and reports crawl time, index size, the server thread's event-loop
 * stalls and memory while indexing, then query and snippet latency.
 *
 *   bun run bench:content --dir=/var/tmp/nimbus-content-bench [--files=20000] [--keep]
 *
 * The directory is created, and deleted afterwards unless --keep. Run it inside a memory cap,
 * as every heavy run on this machine:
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
import { strToU8, zipSync } from "fflate";
import { utils, write } from "xlsx";
import { ContentIndex } from "@nimbus/api/content-index";
import { ContentQuery } from "@nimbus/api/content-query";
import type { SearchScope } from "@nimbus/api/search-index";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "../content-index-protocol";

const { values: options } = parseArgs({
  options: {
    dir: { type: "string" },
    files: { type: "string", default: "20000" },
    keep: { type: "boolean", default: false },
  },
});
if (!options.dir) {
  console.error(
    "Usage: content-bench.ts --dir=<new directory> [--files=N] [--keep]",
  );
  process.exit(2);
}
const directory = path.resolve(options.dir);
const fileCount = Number(options.files);
const root = path.join(directory, "data");
const database = path.join(directory, "content-index.db");

// Deterministic pseudo-words with a Zipf-like frequency, so runs compare.
let seed = 7;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const syllables =
  "ba be bi bo bu ca ce ci co cu da de di do du fa fe fi fo fu ga ge gi go gu la le li lo lu ma me mi mo mu na ne ni no nu pa pe pi po pu ra re ri ro ru sa se si so su ta te ti to tu va ve vi vo vu".split(
    " ",
  );
const vocabulary: string[] = [];
const seen = new Set<string>();
while (vocabulary.length < 40_000) {
  const length = 2 + Math.floor(random() * 3);
  let word = "";
  for (let i = 0; i < length; i++)
    word += syllables[Math.floor(random() * syllables.length)];
  if (!seen.has(word)) {
    seen.add(word);
    vocabulary.push(word);
  }
}
const weights = vocabulary.map((_, rank) => 1 / (rank + 1) ** 1.07);
const cumulative = new Float64Array(vocabulary.length);
let sum = 0;
weights.forEach((weight, index) => {
  sum += weight;
  cumulative[index] = sum;
});
function word() {
  const target = random() * sum;
  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((cumulative[middle] ?? 0) < target) low = middle + 1;
    else high = middle;
  }
  return vocabulary[low] ?? "";
}
function sentence() {
  const words = Array.from({ length: 6 + Math.floor(random() * 14) }, word);
  return `${words.join(" ")}.`;
}
function text(bytes: number) {
  const parts: string[] = [];
  let size = 0;
  while (size < bytes) {
    const paragraph = Array.from(
      { length: 2 + Math.floor(random() * 5) },
      sentence,
    ).join(" ");
    parts.push(paragraph);
    size += paragraph.length + 2;
  }
  return parts.join("\n\n");
}
/** About 7 KB on average, a few much larger. */
const textSize = () => Math.round(Math.exp(7.6 + random() * 1.6) + 200);

function docx(body: string) {
  const paragraphs = body
    .split("\n\n")
    .map((paragraph) => `<w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p>`)
    .join("");
  return zipSync({
    "word/document.xml": strToU8(
      `<w:document xmlns:w="w"><w:body>${paragraphs}</w:body></w:document>`,
    ),
  });
}
function workbook(rows: number) {
  const book = utils.book_new();
  utils.book_append_sheet(
    book,
    utils.aoa_to_sheet(
      Array.from({ length: rows }, (_, row) => [word(), sentence(), row * 3]),
    ),
    "Sheet1",
  );
  const bytes: unknown = write(book, { type: "array", bookType: "xlsx" });
  if (!(bytes instanceof ArrayBuffer))
    throw new Error("SheetJS wrote nothing.");
  return new Uint8Array(bytes);
}

function generate() {
  mkdirSync(root, { recursive: true });
  let bytes = 0;
  for (let index = 0; index < fileCount; index++) {
    const folder = path.join(
      root,
      `Team ${index % 50}`,
      `Project ${Math.floor(index / 50) % 20}`,
    );
    if (index < 1000) mkdirSync(folder, { recursive: true });
    const kind = random();
    let file: string;
    let content: Uint8Array | string;
    if (kind < 0.9) {
      file = path.join(folder, `note-${index}.${kind < 0.6 ? "md" : "txt"}`);
      content = text(textSize());
    } else if (kind < 0.97) {
      file = path.join(folder, `report-${index}.docx`);
      content = docx(text(textSize() * 2));
    } else {
      file = path.join(folder, `sheet-${index}.xlsx`);
      content = workbook(100 + Math.floor(random() * 400));
    }
    writeFileSync(file, content);
    bytes += typeof content === "string" ? content.length : content.byteLength;
  }
  return bytes;
}

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const round = (value: number, digits = 1) =>
  Math.round(value * 10 ** digits) / 10 ** digits;

/** Resident memory, in MB, of a process from /proc: read without blocking on another program. */
function rss(pid: number | "self") {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1e3;
  } catch {
    return 0;
  }
}

/** Resident memory of this process and of its child processes, in MB. */
function memory() {
  let children = 0;
  for (const task of readdirSync("/proc/self/task"))
    for (const child of readFileSync(`/proc/self/task/${task}/children`, "utf8")
      .split(" ")
      .filter(Boolean))
      children += rss(Number(child));
  return { own: rss("self"), children };
}

rmSync(directory, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });
const generatedAt = performance.now();
const corpusBytes = generate();
console.error(
  `Generated ${fileCount} files, ${round(corpusBytes / 1e6)} MB, in ${round((performance.now() - generatedAt) / 1000)} s.`,
);

// The server's thread: how late a 10 ms timer fires while the worker indexes.
const lags: number[] = [];
let last = performance.now();
const lagTimer = setInterval(() => {
  const now = performance.now();
  lags.push(Math.max(0, now - last - 10));
  last = now;
}, 10);
let peak = { own: 0, children: 0 };
const memoryTimer = setInterval(() => {
  const sample = memory();
  peak = {
    own: Math.max(peak.own, sample.own),
    children: Math.max(peak.children, sample.children),
  };
}, 500);

const worker = new Worker(
  new URL("../content-index.worker.ts", import.meta.url),
  {
    type: "module",
  },
);
const post = (message: ContentIndexInbound) => worker.postMessage(message);
const crawled = Promise.withResolvers<ContentIndexOutbound>();
worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
  if (event.data.type === "failed") console.error(event.data.message);
  else if (event.data.type === "crawled") crawled.resolve(event.data);
};
const crawlStarted = performance.now();
post({
  type: "start",
  root,
  database,
  vectors: path.join(path.dirname(database), "content-vectors.db"),
});
const report = await crawled.promise;
const crawlMs = performance.now() - crawlStarted;
clearInterval(lagTimer);
clearInterval(memoryTimer);
const stopped = Promise.withResolvers<void>();
worker.onmessage = (event: MessageEvent<ContentIndexOutbound>) => {
  if (event.data.type === "stopped") stopped.resolve();
};
post({ type: "stop" });
await stopped.promise;
worker.terminate();

const size = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};
const indexBytes = size(database) + size(`${database}-wal`);

const reader = ContentIndex.openReader(database);
if (!reader) throw new Error("The indexer made no index.");
const all: SearchScope = { type: "all" };
const grants: SearchScope = {
  type: "grants",
  paths: ["Team 1", "Team 2", "Team 3"],
};
const queries: Record<string, string> = {
  "most common word": `${vocabulary[0]} `,
  "common word (rank 20)": `${vocabulary[20]} `,
  "mid word (rank 2000)": `${vocabulary[2000]} `,
  "rare word (rank 20000)": `${vocabulary[20000]} `,
  "two words": `${vocabulary[5]} ${vocabulary[300]} `,
  "three-letter prefix": (vocabulary[3] ?? "").slice(0, 3),
};
const results: Record<string, unknown> = {};
for (const [label, typed] of Object.entries(queries)) {
  const query = ContentQuery.parse(typed);
  if (!query) continue;
  const time = (scope: SearchScope) => {
    const runs: number[] = [];
    let total = 0;
    for (let run = 0; run < 7; run++) {
      const started = performance.now();
      total = reader.search(query, { root: "", scope }, 50, 0).total;
      runs.push(performance.now() - started);
    }
    return { ms: round(median(runs), 2), total };
  };
  const hits = reader.search(query, { root: "", scope: all }, 20, 0).hits;
  const snippetRuns: number[] = [];
  for (let run = 0; run < 7; run++) {
    const started = performance.now();
    for (const hit of hits) reader.snippet(hit.id, hit.path, query);
    snippetRuns.push(performance.now() - started);
  }
  results[label] = {
    admin: time(all),
    threeGrants: time(grants),
    snippets20Ms: round(median(snippetRuns), 2),
  };
}
reader.close();

const sorted = [...lags].sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      files: fileCount,
      corpusMB: round(corpusBytes / 1e6),
      crawl: {
        report,
        seconds: round(crawlMs / 1000),
        filesPerSecond: round(fileCount / (crawlMs / 1000)),
      },
      indexMB: round(indexBytes / 1e6),
      serverThreadLagMs: {
        p50: round(sorted[Math.floor(sorted.length * 0.5)] ?? 0, 2),
        p99: round(sorted[Math.floor(sorted.length * 0.99)] ?? 0, 2),
        max: round(sorted.at(-1) ?? 0, 2),
        over50: sorted.filter((lag) => lag > 50).length,
      },
      peakMemoryMB: {
        server: round(peak.own),
        extraction: round(peak.children),
      },
      queries: results,
    },
    null,
    2,
  ),
);
if (!options.keep) rmSync(directory, { recursive: true, force: true });
