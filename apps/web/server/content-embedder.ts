import path from "node:path";
import * as Effect from "effect/Effect";
import * as ProcessPool from "./implementation/process-pool";
import { retireAfter } from "./process-idle";
import type { VectorModel } from "@nimbus/api/content-vectors";
import type { ModelFiles } from "@nimbus/api/semantic-assets";
import { CHUNKER_VERSION } from "./content-chunks";
import {
  ContentEmbedProtocol,
  DIMENSIONS,
  type EmbedRequest,
} from "./content-embed-protocol";
import { lowPriority } from "./process-priority";

/**
 * Embeds text in a bounded process outside the server (content-embed.child.ts), under prlimit
 * (memory, CPU time, files, no writes, no core dumps). The indexer's runs at the lowest CPU and
 * I/O priority (`priority: "low"`), so embedding never takes time from serving files; searches
 * have one of their own at normal priority, so a search never waits behind a batch. A job past
 * its deadline kills the process; it is replaced after that, after any reply it could not give,
 * and after `jobsPerChild` jobs, and exits once idle for `idleMs`. Jobs run one at a time.
 */
export type EmbedderOptions = {
  model: ModelFiles;
  /** ONNX Runtime's threads for one batch. */
  threads: number;
  priority: "low" | "normal";
  /** RLIMIT_DATA of the process: Bun and ONNX Runtime reserve more than they use. */
  memoryBytes?: number;
  jobsPerChild?: number;
  idleMs?: number;
  /** The process's script; tests substitute one that misbehaves. */
  script?: string;
};

/** A file's passages: spans of its text, each with its unit vector. */
export type EmbeddedPassages = {
  id: number;
  chunks: { start: number; end: number; vector: Float32Array }[];
};

/** What a job gave: its answer, or why there is none. */
export type Embedded<T> =
  | { type: "done"; value: T }
  | { type: "timeout"; message: string }
  | { type: "failed"; message: string };

const wrong = (message: string) => ({ type: "failed" as const, message });

function decodeReply(line: string) {
  const reply = ContentEmbedProtocol.parseReply(line);
  if (!reply) return wrong("The embedding process sent a reply it should not.");
  if (reply.type === "failed") return reply;
  if (reply.type === "query") {
    const vector = ContentEmbedProtocol.decode(reply.vector);
    return vector?.length === DIMENSIONS
      ? { type: "query" as const, vector }
      : wrong("The embedding process sent a vector of the wrong size.");
  }
  const documents: EmbeddedPassages[] = [];
  for (const document of reply.documents) {
    const vectors = ContentEmbedProtocol.decode(document.vectors);
    if (vectors?.length !== document.chunks.length * DIMENSIONS)
      return wrong(
        "The embedding process sent passage vectors of the wrong size.",
      );
    documents.push({
      id: document.id,
      chunks: document.chunks.map((chunk, at) => ({
        ...chunk,
        vector: vectors.slice(at * DIMENSIONS, (at + 1) * DIMENSIONS),
      })),
    });
  }
  return { type: "documents" as const, documents };
}

type DecodedReply = ReturnType<typeof decodeReply>;

function validate(request: EmbedRequest, reply: DecodedReply) {
  if (reply.type === "failed") return reply;
  if (request.type === "query" && reply.type === "query") return reply;
  if (
    request.type === "documents" &&
    reply.type === "documents" &&
    reply.documents.length === request.documents.length &&
    reply.documents.every((doc, i) => doc.id === request.documents[i]?.id)
  )
    return reply;
  return wrong("The embedding process's reply does not match its request.");
}

const defaultScript = path.join(import.meta.dir, "content-embed.child.ts");

function open({
  model,
  threads,
  priority,
  // Resident at most ~600 MiB with 4 threads and full batches, but the data limit also counts
  // what Bun and the allocator reserve: below 3 GiB, full batches failed now and then.
  memoryBytes = 4 * 1024 * 1024 * 1024,
  jobsPerChild = 2_000,
  idleMs = 30_000,
  script = defaultScript,
}: EmbedderOptions) {
  const prefix = priority === "low" ? lowPriority() : [];
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    // It writes no files: no transpiler cache, which the file size limit would refuse.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  const pool = ProcessPool.make<EmbedRequest, DecodedReply>({
    size: 1,
    jobsPerChild,
    retire: retireAfter(idleMs),
    timeout: (ms) => `Embedding took longer than ${ms} ms.`,
    failed: "The embedding process could not be given the text.",
    start,
    validate,
  });

  function start(
    answer: (reply: DecodedReply) => void,
    exit: (reason: string) => void,
  ) {
    const spawned = Bun.spawn(
      [
        ...prefix,
        "prlimit",
        `--data=${memoryBytes}`,
        // Hours of CPU: never reached by jobs that each finish in time.
        `--cpu=${jobsPerChild * 60}`,
        "--core=0",
        "--nofile=128",
        "--fsize=0",
        "--",
        process.execPath,
        "--smol",
        script,
        model.onnx,
        model.vocab,
        String(threads),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore", env },
    );
    spawned.unref();
    void (async () => {
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of spawned.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.length > ContentEmbedProtocol.maxReplyChars) {
          answer({
            type: "failed",
            message: `The embedding process sent a reply over ${ContentEmbedProtocol.maxReplyChars} characters.`,
          });

          return;
        }
        for (
          let newline = buffered.indexOf("\n");
          newline >= 0;
          newline = buffered.indexOf("\n")
        ) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          answer(decodeReply(line));
        }
      }
    })().catch(() => exit("The embedding process output could not be read."));
    void spawned.exited.then((code) =>
      exit(
        `The embedding process ended with ${spawned.signalCode ?? `code ${code}`}.`,
      ),
    );
    return {
      send: async (request: EmbedRequest) => {
        await spawned.stdin.write(ContentEmbedProtocol.request(request));
        await spawned.stdin.flush();
      },
      kill: () => spawned.kill("SIGKILL"),
    };
  }

  const documents = Effect.fn("ContentEmbedder.documents")(function* (
    texts: readonly { id: number; text: string }[],
    timeoutMs: number,
  ) {
    const reply = yield* pool.submit(
      { type: "documents", documents: [...texts] },
      timeoutMs,
    );
    if (reply.type === "timeout" || reply.type === "failed") return reply;
    if (reply.type !== "documents")
      return wrong(
        "The embedding process answered files with a query's vector.",
      );
    return { type: "done" as const, value: reply.documents };
  });

  const query = Effect.fn("ContentEmbedder.query")(function* (
    text: string,
    timeoutMs: number,
  ) {
    const reply = yield* pool.submit({ type: "query", text }, timeoutMs).pipe(
      Effect.catchTags({
        ProcessStartFailure: ({ message }) => Effect.succeed(wrong(message)),
      }),
    );
    if (reply.type === "timeout" || reply.type === "failed") return reply;
    if (reply.type !== "query")
      return wrong("The embedding process answered a query with files.");
    return { type: "done" as const, value: reply.vector };
  });

  return {
    documents,
    query,
    /** Stop the embedding process, for tests and shutdown. */
    close: pool.close,
  };
}

function create(options: EmbedderOptions) {
  const worker = open(options);
  return {
    documents: (
      ...args: Parameters<typeof worker.documents>
    ): Promise<Embedded<EmbeddedPassages[]>> =>
      Effect.runPromise(worker.documents(...args)),
    query: (text: string, ms: number): Promise<Embedded<Float32Array>> =>
      Effect.runPromise(worker.query(text, ms)),
    close: worker.close,
  };
}

/** The vectors `model` gives, as stored: a new model or passage cutter embeds every file again. */
const vectorModel = (model: ModelFiles): VectorModel => ({
  id: `${model.id}+chunks-${CHUNKER_VERSION}`,
  dimensions: DIMENSIONS,
});

export type ContentEmbedder = ReturnType<typeof create>;
export const ContentEmbedder = { create, open, vectorModel } as const;
