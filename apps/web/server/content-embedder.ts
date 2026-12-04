import path from "node:path";
import type { Subprocess } from "bun";
import type { VectorModel } from "@nimbus/api/content-vectors";
import type { ModelFiles } from "@nimbus/api/semantic-assets";
import { CHUNKER_VERSION } from "./content-chunks";
import {
  ContentEmbedProtocol,
  DIMENSIONS,
  type EmbedReply,
  type EmbedRequest,
} from "./content-embed-protocol";
import { lowPriority } from "./content-extractors";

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

const defaultScript = path.join(import.meta.dir, "content-embed.child.ts");

type Child = {
  process: Subprocess<"pipe", "pipe", "ignore">;
  jobs: number;
  running: ((reply: EmbedReply | null) => void) | null;
  idle: ReturnType<typeof setTimeout> | null;
};

function create({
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
  let child: Child | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  function settle(target: Child, reply: EmbedReply | null) {
    const running = target.running;
    target.running = null;
    running?.(reply);
  }

  function end(target: Child) {
    if (child === target) child = null;
    if (target.idle) clearTimeout(target.idle);
    target.process.kill("SIGKILL");
  }

  function start(): Child {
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
    const started: Child = {
      process: spawned,
      jobs: 0,
      running: null,
      idle: null,
    };
    void (async () => {
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of spawned.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.length > ContentEmbedProtocol.maxReplyChars) {
          settle(started, {
            type: "failed",
            message: `The embedding process sent a reply over ${ContentEmbedProtocol.maxReplyChars} characters.`,
          });
          end(started);
          return;
        }
        for (
          let newline = buffered.indexOf("\n");
          newline >= 0;
          newline = buffered.indexOf("\n")
        ) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          settle(started, ContentEmbedProtocol.parseReply(line));
        }
      }
    })().catch(() => end(started));
    void spawned.exited.then((code) => {
      settle(started, {
        type: "failed",
        message: `The embedding process ended with ${spawned.signalCode ?? `code ${code}`}.`,
      });
      end(started);
    });
    return started;
  }

  function run(
    request: EmbedRequest,
    timeoutMs: number,
  ): Promise<EmbedReply | { type: "timeout"; message: string }> {
    const target = child ?? start();
    child = target;
    if (target.idle) clearTimeout(target.idle);
    target.idle = null;
    target.jobs++;
    return new Promise<EmbedReply | { type: "timeout"; message: string }>(
      (resolve) => {
        const deadline = setTimeout(() => {
          target.running = null;
          resolve({
            type: "timeout",
            message: `Embedding took longer than ${timeoutMs} ms.`,
          });
          end(target);
        }, timeoutMs);
        target.running = (reply) => {
          clearTimeout(deadline);
          resolve(
            reply ?? {
              type: "failed",
              message: "The embedding process sent a reply it should not.",
            },
          );
        };
        try {
          void target.process.stdin.write(
            ContentEmbedProtocol.request(request),
          );
          void target.process.stdin.flush();
        } catch (error) {
          settle(target, {
            type: "failed",
            message: `The embedding process could not be given the text: ${String(error)}`,
          });
          end(target);
        }
      },
    ).then((reply) => {
      if (
        reply.type === "failed" ||
        target.jobs >= jobsPerChild ||
        child !== target
      )
        end(target);
      else {
        target.idle = setTimeout(() => end(target), idleMs);
        target.idle.unref();
      }
      return reply;
    });
  }

  /** Run `job` after every job before it. */
  function inTurn<T>(job: () => Promise<T>) {
    const result = queue.then(job);
    queue = result.catch(() => undefined);
    return result;
  }

  const wrong = (message: string) => ({ type: "failed" as const, message });

  /** Each file's passages and their vectors, or why there are none. */
  async function documents(
    texts: readonly { id: number; text: string }[],
    timeoutMs: number,
  ): Promise<Embedded<EmbeddedPassages[]>> {
    const reply = await inTurn(() =>
      run({ type: "documents", documents: [...texts] }, timeoutMs),
    );
    if (reply.type === "timeout" || reply.type === "failed") return reply;
    if (reply.type !== "documents")
      return wrong(
        "The embedding process answered files with a query's vector.",
      );
    const value: EmbeddedPassages[] = [];
    for (const [index, document] of reply.documents.entries()) {
      const vectors = ContentEmbedProtocol.decode(document.vectors);
      if (
        document.id !== texts[index]?.id ||
        vectors?.length !== document.chunks.length * DIMENSIONS
      )
        return wrong(
          "The embedding process's reply does not match the files it was given.",
        );
      value.push({
        id: document.id,
        chunks: document.chunks.map((chunk, at) => ({
          ...chunk,
          vector: vectors.slice(at * DIMENSIONS, (at + 1) * DIMENSIONS),
        })),
      });
    }
    if (value.length !== texts.length)
      return wrong(
        "The embedding process's reply does not match the files it was given.",
      );
    return { type: "done", value };
  }

  /** A search's unit vector, or why there is none. */
  async function query(
    text: string,
    timeoutMs: number,
  ): Promise<Embedded<Float32Array>> {
    const reply = await inTurn(() => run({ type: "query", text }, timeoutMs));
    if (reply.type === "timeout" || reply.type === "failed") return reply;
    if (reply.type !== "query")
      return wrong("The embedding process answered a query with files.");
    const vector = ContentEmbedProtocol.decode(reply.vector);
    return vector?.length === DIMENSIONS
      ? { type: "done", value: vector }
      : wrong("The embedding process sent a vector of the wrong size.");
  }

  return {
    documents,
    query,
    /** Stop the embedding process, for tests and shutdown. */
    close() {
      if (child) end(child);
    },
  };
}

/** The vectors `model` gives, as stored: a new model or passage cutter embeds every file again. */
const vectorModel = (model: ModelFiles): VectorModel => ({
  id: `${model.id}+chunks-${CHUNKER_VERSION}`,
  dimensions: DIMENSIONS,
});

export type ContentEmbedder = ReturnType<typeof create>;
export const ContentEmbedder = { create, vectorModel } as const;
