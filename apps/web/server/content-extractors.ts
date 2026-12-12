import { ProcessFailure } from "./contracts/process";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as ProcessPool from "./implementation/process-pool";
import { retireAfter } from "./process-idle";
import {
  ContentExtractProtocol,
  type ExtractReply,
  type ExtractRequest,
} from "./content-extract-protocol";

/**
 * Reads the text of untrusted files outside the server: office documents and spreadsheets in
 * one long-lived extraction process (content-extract.child.ts), PDFs in a pdftotext process per
 * file. Both run under prlimit (memory, CPU time, files, no writes, no core dumps) and, where
 * the system has them, at the lowest CPU and I/O priority (nice 19, ionice idle), so indexing
 * never takes time from serving files. A job past its deadline kills its process; the
 * extraction process is replaced after that, after any reply it could not give, and after
 * `jobsPerChild` jobs, and exits once idle for `idleMs`. Jobs run one at a time.
 */
export type ExtractorOptions = {
  /** Wall-clock bound of one job, after which its process is killed. */
  timeoutMs?: number;
  /** RLIMIT_DATA of the extraction process: Bun reserves far more address space than it uses. */
  memoryBytes?: number;
  /** RLIMIT_AS of pdftotext. */
  pdfMemoryBytes?: number;
  jobsPerChild?: number;
  idleMs?: number;
  /** The extraction process's script; tests substitute one that misbehaves. */
  script?: string;
  /** pdftotext's path, or null where it is not installed (PDFs then fail). */
  pdftotext?: string | null;
};

const defaultScript = path.join(import.meta.dir, "content-extract.child.ts");

/** `nice -n 19` and `ionice -c3` where installed: lowest CPU priority, idle-only disk time. */
export function lowPriority() {
  const prefix: string[] = [];
  const nice = Bun.which("nice");
  const ionice = Bun.which("ionice");
  if (nice) prefix.push(nice, "-n", "19");
  if (ionice) prefix.push(ionice, "-c3");
  return prefix;
}

function create({
  timeoutMs = 20_000,
  memoryBytes = 1024 * 1024 * 1024,
  pdfMemoryBytes = 1024 * 1024 * 1024,
  jobsPerChild = 500,
  idleMs = 30_000,
  script = defaultScript,
  pdftotext = Bun.which("pdftotext"),
}: ExtractorOptions = {}) {
  const prefix = lowPriority();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    // It writes no files: no transpiler cache, which the file size limit would refuse.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  const pool = ProcessPool.make<ExtractRequest, ExtractReply>({
    size: 1,
    jobsPerChild,
    retire: retireAfter(idleMs),
    timeout: (ms) => `Reading the file took longer than ${ms} ms.`,
    failed: "The extraction process could not be given the file.",
    start,
  });

  function start(
    answer: (reply: ExtractReply) => void,
    exit: (reason: string) => void,
  ) {
    const spawned = Bun.spawn(
      [
        ...prefix,
        "prlimit",
        `--data=${memoryBytes}`,
        // Never reached by jobs that each finish in time.
        `--cpu=${Math.ceil((jobsPerChild * timeoutMs) / 1000)}`,
        "--core=0",
        "--nofile=64",
        "--fsize=0",
        "--",
        process.execPath,
        "--smol",
        script,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore", env },
    );
    spawned.unref();
    void (async () => {
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of spawned.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.length > ContentExtractProtocol.maxReplyChars) {
          answer({
            type: "failed",
            message: `The extraction process sent a reply over ${ContentExtractProtocol.maxReplyChars} characters.`,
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
          answer(
            ContentExtractProtocol.parseReply(line) ?? {
              type: "failed",
              message: "The extraction process sent a reply it should not.",
            },
          );
        }
      }
    })().catch(() => exit("The extraction process output could not be read."));
    void spawned.exited.then((code) =>
      exit(
        `The extraction process ended with ${spawned.signalCode ?? `code ${code}`}.`,
      ),
    );
    return {
      send: async (request: ExtractRequest) => {
        await spawned.stdin.write(ContentExtractProtocol.request(request));
        await spawned.stdin.flush();
      },
      kill: () => spawned.kill("SIGKILL"),
    };
  }

  /** pdftotext's text of the PDF at `file`, cut at `limit` characters. */
  async function pdf(file: string, limit: number): Promise<ExtractReply> {
    if (!pdftotext)
      return {
        type: "failed",
        message:
          "pdftotext (poppler-utils) is not installed, so PDFs are not searched by their text. The Docker image includes it.",
      };
    const spawned = Bun.spawn(
      [
        ...prefix,
        "prlimit",
        `--as=${pdfMemoryBytes}`,
        `--cpu=${Math.ceil(timeoutMs / 1000)}`,
        "--core=0",
        "--nofile=64",
        "--fsize=0",
        "--",
        pdftotext,
        "-q",
        "-enc",
        "UTF-8",
        file,
        "-",
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        env,
      },
    );
    // UTF-8 takes at most four bytes a character, so this many bytes hold `limit` characters.
    const maxBytes = limit * 4;
    const chunks: Uint8Array[] = [];
    let size = 0;
    let cut = false;
    const reader = spawned.stdout.getReader();
    for (
      let read = await reader.read();
      !read.done;
      read = await reader.read()
    ) {
      chunks.push(read.value);
      size += read.value.byteLength;
      if (size >= maxBytes) {
        cut = true;
        spawned.kill("SIGKILL");
        await reader.cancel();
        break;
      }
    }
    const code = await spawned.exited;
    if (!cut && spawned.signalCode === "SIGKILL")
      return {
        type: "timeout",
        message: `pdftotext did not finish within ${timeoutMs} ms.`,
      };
    if (!cut && code !== 0)
      // pdftotext exits 1 for a file it cannot open, 3 for one it may not copy text from.
      return code === 1 || code === 3
        ? { type: "damaged" }
        : {
            type: "failed",
            message: `pdftotext exited with ${spawned.signalCode ?? `code ${code}`}.`,
          };
    const text = new TextDecoder()
      .decode(Buffer.concat(chunks))
      // Pages are separated by form feeds.
      .replaceAll("\f", "\n");
    return text.length > limit || cut
      ? { type: "text", text: text.slice(0, limit), partial: true }
      : { type: "text", text, partial: false };
  }

  return {
    extract: (request: ExtractRequest) =>
      Effect.runPromise(pool.submit(request, timeoutMs)),
    pdf: (file: string, limit: number) =>
      pool
        .exclusive(
          Effect.tryPromise({
            try: () => pdf(file, limit),
            catch: (cause) =>
              new ProcessFailure({ message: "PDF extraction failed.", cause }),
          }),
        )
        .pipe(
          Effect.mapError((error) => error.cause ?? error),
          Effect.runPromise,
        ),
    close: pool.close,
  };
}

export type ContentExtractors = ReturnType<typeof create>;
export const ContentExtractors = { create } as const;
