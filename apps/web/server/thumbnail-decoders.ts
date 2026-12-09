import path from "node:path";
import type { Subprocess } from "bun";
import {
  ThumbnailFrames,
  type DecodeReply,
  type DecodeRequest,
} from "./thumbnail-frames";

/**
 * A small pool of long-lived processes that decode untrusted images (thumbnail-decode.child.ts)
 * for thumbnails, posters and details, so no image is decoded in the server: a hostile one can
 * only crash, stall or exhaust its own process. Each runs under prlimit (data, CPU time, files,
 * no writes) and does one job at a time; a job past its deadline kills its process. A process
 * is replaced after `jobsPerChild` jobs or any job that did not end in what it asked for, and
 * exits once idle for `idleMs`. Starting one costs about as much as drawing dozens of
 * thumbnails, hence the reuse.
 */
export type DecoderOptions = {
  /** Processes at most, each doing one job at a time. */
  size: number;
  /** The square thumbnails fit inside, and the most pixels an input may decode to. */
  thumbnailSize: number;
  maxInputPixels: number;
  jobsPerChild?: number;
  /** Wall-clock bound of one job, after which its process is killed. */
  timeoutMs?: number;
  idleMs?: number;
  /** RLIMIT_DATA of each process: Bun reserves far more address space than it uses. */
  memoryBytes?: number;
};

const script = path.join(import.meta.dir, "thumbnail-decode.child.ts");
/** A thumbnail is a few KB, the largest poster a few MB; a reply this large means the process is broken. */
const maxReplyBytes = 32 * 1024 * 1024;

type Settle = (reply: DecodeReply) => void;

type Decoder = {
  child: Subprocess<"pipe", "pipe", "ignore">;
  jobs: number;
  /** Who waits for the job running, if one is. */
  running: Settle | null;
  idle: ReturnType<typeof setTimeout> | null;
};

function create({
  size,
  thumbnailSize,
  maxInputPixels,
  jobsPerChild = 200,
  timeoutMs = 15_000,
  idleMs = 30_000,
  memoryBytes = 1024 * 1024 * 1024,
}: DecoderOptions) {
  const free: Decoder[] = [];
  const all = new Set<Decoder>();
  const waiting: ((decoder: Decoder) => void)[] = [];

  /** Answer the job running on `decoder`, once. */
  function settle(decoder: Decoder, reply: DecodeReply) {
    const running = decoder.running;
    decoder.running = null;
    running?.(reply);
  }

  function end(decoder: Decoder) {
    if (!all.delete(decoder)) return;
    const index = free.indexOf(decoder);
    if (index >= 0) free.splice(index, 1);
    if (decoder.idle) clearTimeout(decoder.idle);
    decoder.child.kill("SIGKILL");
  }

  function start(): Decoder {
    const child = Bun.spawn(
      [
        "prlimit",
        `--data=${memoryBytes}`,
        // Never reached by jobs that each finish in time: every job is bounded by the deadline.
        `--cpu=${Math.ceil((jobsPerChild * timeoutMs) / 1000)}`,
        "--core=0",
        "--nofile=64",
        "--fsize=0",
        "--",
        process.execPath,
        "--smol",
        script,
        String(thumbnailSize),
        String(maxInputPixels),
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          // It writes no files: no transpiler cache, which the file size limit would refuse.
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
      },
    );
    // Idle decoders never keep the server, or a test run, from exiting.
    child.unref();
    const decoder: Decoder = { child, jobs: 0, running: null, idle: null };
    all.add(decoder);
    void (async () => {
      const frames = ThumbnailFrames.reader(maxReplyBytes);
      for await (const chunk of child.stdout) {
        const complete = frames.push(chunk);
        if (complete === null) {
          settle(decoder, {
            type: "failed",
            message: `The thumbnail decoder sent a reply over ${maxReplyBytes} bytes.`,
          });
          end(decoder);
          return;
        }
        for (const { type, payload } of complete)
          settle(
            decoder,
            ThumbnailFrames.parseReply(type, payload) ?? {
              type: "failed",
              message: `The thumbnail decoder sent a reply of unknown type ${type}.`,
            },
          );
      }
    })().catch(() => end(decoder));
    void child.exited.then((code) => {
      settle(decoder, {
        type: "failed",
        message: `The thumbnail decoder ended with ${child.signalCode ?? `code ${code}`} while drawing it.`,
      });
      end(decoder);
    });
    return decoder;
  }

  function acquire(signal: AbortSignal) {
    const decoder = free.pop();
    if (decoder) {
      if (decoder.idle) clearTimeout(decoder.idle);
      decoder.idle = null;
      return Promise.resolve(decoder);
    }
    if (all.size < size) return Promise.resolve(start());
    return new Promise<Decoder>((resolve, reject) => {
      const take = (next: Decoder) => {
        signal.removeEventListener("abort", leave);
        resolve(next);
      };
      const leave = () => {
        const index = waiting.indexOf(take);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      waiting.push(take);
      signal.addEventListener("abort", leave, { once: true });
    });
  }

  /** Hand a decoder to the next waiter, or keep it until it has been idle too long. */
  function release(decoder: Decoder, reusable: boolean) {
    if (!reusable || decoder.jobs >= jobsPerChild) end(decoder);
    const next = waiting.shift();
    if (next) {
      next(all.has(decoder) ? decoder : start());
      return;
    }
    if (!all.has(decoder)) return;
    decoder.idle = setTimeout(() => end(decoder), idleMs);
    decoder.idle.unref();
    free.push(decoder);
  }

  function run(decoder: Decoder, request: DecodeRequest) {
    decoder.jobs++;
    return new Promise<DecodeReply>((resolve) => {
      const deadline = setTimeout(() => {
        settle(decoder, {
          type: "timeout",
          message: `The thumbnail decoder did not finish within ${timeoutMs} ms.`,
        });
        end(decoder);
      }, timeoutMs);
      decoder.running = (reply) => {
        clearTimeout(deadline);
        resolve(reply);
      };
      try {
        void decoder.child.stdin.write(ThumbnailFrames.request(request));
        void decoder.child.stdin.flush();
      } catch (error) {
        // Its process ended since it was last free; its exit answers nothing it was not given.
        settle(decoder, {
          type: "failed",
          message: `The thumbnail decoder could not be given the image: ${String(error)}`,
        });
        end(decoder);
      }
    });
  }

  return {
    /**
     * The thumbnail of `request`, or why there is none, as a value. A caller that leaves stops
     * waiting at once; its job still finishes, within its deadline, before the process is reused.
     */
    async decode(
      request: DecodeRequest,
      signal: AbortSignal,
    ): Promise<DecodeReply> {
      if (signal.aborted) throw signal.reason;
      const { promise: left, reject } = Promise.withResolvers<never>();
      const leave = () => reject(signal.reason);
      signal.addEventListener("abort", leave, { once: true });
      const job = acquire(signal).then((decoder) => {
        // Left while a decoder was found: it goes back unused.
        if (signal.aborted) {
          release(decoder, true);
          throw signal.reason;
        }
        return run(decoder, request).then((sent) => {
          const reply: DecodeReply = ThumbnailFrames.answers(request, sent)
            ? sent
            : {
                type: "failed",
                message: `The thumbnail decoder answered a ${request.type} request with a ${sent.type} reply.`,
              };
          release(decoder, reply.type !== "timeout" && reply.type !== "failed");
          return reply;
        });
      });
      try {
        return await Promise.race([job, left]);
      } finally {
        signal.removeEventListener("abort", leave);
      }
    },
    /** Stop every process, for tests and shutdown. */
    close() {
      for (const decoder of [...all]) end(decoder);
    },
  };
}

export type ThumbnailDecoders = ReturnType<typeof create>;
export const ThumbnailDecoders = { create } as const;
