import { decoderPriority } from "./process-priority";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { untilAbort } from "./implementation/preview-jobs";
import { previewPromise } from "./preview-runtime";
import * as ProcessPool from "./implementation/process-pool";
import { retireAfter } from "./process-idle";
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

function create({
  size,
  thumbnailSize,
  maxInputPixels,
  jobsPerChild = 200,
  timeoutMs = 15_000,
  idleMs = 30_000,
  memoryBytes = 1024 * 1024 * 1024,
}: DecoderOptions) {
  const pool = ProcessPool.make<DecodeRequest, DecodeReply>({
    size: size,
    jobsPerChild,
    retire: retireAfter(idleMs),
    timeout: (ms) => `The thumbnail decoder did not finish within ${ms} ms.`,
    failed: "The thumbnail decoder could not be given the image.",
    start,
    validate: (request, sent) =>
      ThumbnailFrames.answers(request, sent)
        ? sent
        : {
            type: "failed",
            message: `The thumbnail decoder answered a ${request.type} request with a ${sent.type} reply.`,
          },
  });

  function start(
    answer: (reply: DecodeReply) => void,
    exit: (reason: string) => void,
  ) {
    const spawned = Bun.spawn(
      [
        ...decoderPriority,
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
    spawned.unref();
    void (async () => {
      const frames = ThumbnailFrames.reader(maxReplyBytes);
      for await (const chunk of spawned.stdout) {
        const complete = frames.push(chunk);
        if (complete === null) {
          answer({
            type: "failed",
            message: `The thumbnail decoder sent a reply over ${maxReplyBytes} bytes.`,
          });

          return;
        }
        for (const { type, payload } of complete)
          answer(
            ThumbnailFrames.parseReply(type, payload) ?? {
              type: "failed",
              message: `The thumbnail decoder sent a reply of unknown type ${type}.`,
            },
          );
      }
    })().catch(() => exit("The thumbnail decoder output could not be read."));
    void spawned.exited.then((code) =>
      exit(
        `The thumbnail decoder ended with ${spawned.signalCode ?? `code ${code}`}.`,
      ),
    );
    return {
      send: async (request: DecodeRequest) => {
        await spawned.stdin.write(ThumbnailFrames.request(request));
        await spawned.stdin.flush();
      },
      kill: () => spawned.kill("SIGKILL"),
    };
  }

  const decodeEffect = Effect.fn("ThumbnailDecoders.decode")(function* (
    request: DecodeRequest,
    signal: AbortSignal,
  ): Effect.fn.Return<DecodeReply, DriveFailure> {
    const cancelled = () =>
      new DriveFailure({ operation: "decode image", cause: signal.reason });
    if (signal.aborted) return yield* cancelled();
    let started = false;
    const job = pool
      .submit(request, timeoutMs, () => {
        started = true;
      })
      .pipe(
        Effect.catchTags({
          ProcessStartFailure: ({ message }) =>
            Effect.succeed({ type: "failed", message } as const),
        }),
      );
    // Once started, the pool owns the bounded job until reply, timeout or pool.close().
    // The caller can leave immediately without killing a decoder that can be reused.
    return yield* Effect.acquireUseRelease(
      Effect.forkDetach(job, { startImmediately: true }),
      (fiber) =>
        Effect.raceFirst(Fiber.join(fiber), untilAbort(signal, cancelled)),
      (fiber) => (started ? Effect.void : Fiber.interrupt(fiber)),
    );
  });

  return {
    decodeEffect,
    decode: previewPromise(decodeEffect),
    close: pool.close,
  };
}

export type ThumbnailDecoders = ReturnType<typeof create>;
export const ThumbnailDecoders = { create } as const;
