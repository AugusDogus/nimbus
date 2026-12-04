import path from "node:path";
import type { Subprocess } from "bun";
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

type Child = {
  process: Subprocess<"pipe", "pipe", "ignore">;
  jobs: number;
  running: ((reply: ExtractReply) => void) | null;
  idle: ReturnType<typeof setTimeout> | null;
};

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
  let child: Child | null = null;
  /** Jobs run one at a time, in order. */
  let queue: Promise<unknown> = Promise.resolve();

  function settle(target: Child, reply: ExtractReply) {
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
        if (buffered.length > ContentExtractProtocol.maxReplyChars) {
          settle(started, {
            type: "failed",
            message: `The extraction process sent a reply over ${ContentExtractProtocol.maxReplyChars} characters.`,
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
          settle(
            started,
            ContentExtractProtocol.parseReply(line) ?? {
              type: "failed",
              message: "The extraction process sent a reply it should not.",
            },
          );
        }
      }
    })().catch(() => end(started));
    void spawned.exited.then((code) => {
      settle(started, {
        type: "failed",
        message: `The extraction process ended with ${spawned.signalCode ?? `code ${code}`} while reading the file.`,
      });
      end(started);
    });
    return started;
  }

  function run(request: ExtractRequest) {
    const target = child ?? start();
    child = target;
    if (target.idle) clearTimeout(target.idle);
    target.idle = null;
    target.jobs++;
    return new Promise<ExtractReply>((resolve) => {
      const deadline = setTimeout(() => {
        settle(target, {
          type: "timeout",
          message: `Reading the file took longer than ${timeoutMs} ms.`,
        });
        end(target);
      }, timeoutMs);
      target.running = (reply) => {
        clearTimeout(deadline);
        resolve(reply);
      };
      try {
        void target.process.stdin.write(
          ContentExtractProtocol.request(request),
        );
        void target.process.stdin.flush();
      } catch (error) {
        settle(target, {
          type: "failed",
          message: `The extraction process could not be given the file: ${String(error)}`,
        });
        end(target);
      }
    }).then((reply) => {
      // A failure may have left it in any state; a timeout ended it already.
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

  /** Run `job` after every job before it, so only one process reads at a time. */
  function inTurn<T>(job: () => Promise<T>) {
    const result = queue.then(job);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    /** The text of an office document or spreadsheet, or why there is none, as a value. */
    extract: (request: ExtractRequest) => inTurn(() => run(request)),
    /** The text of a PDF, or why there is none, as a value. */
    pdf: (file: string, limit: number) => inTurn(() => pdf(file, limit)),
    /** Stop the extraction process, for tests and shutdown. */
    close() {
      if (child) end(child);
    },
  };
}

export type ContentExtractors = ReturnType<typeof create>;
export const ContentExtractors = { create } as const;
