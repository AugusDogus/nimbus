import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import {
  DatabaseContents,
  type DatabaseListing,
  type DatabaseRows,
} from "@/lib/database-contents";
import { FileSignature } from "@/lib/file-signature";
import {
  ArchiveChanged,
  ArchiveReadFailed,
  type OpenedArchive,
} from "./archive-contents";
import { FileVersion } from "./file-version";
import { createLimiter } from "./thumbnails";

/**
 * A SQLite database's tables and rows, read for its preview by Bun's own SQLite in a child
 * process (sqlite-read.child.ts), never in the server: a hostile file can only stall or crash
 * that process, which runs under prlimit with a deadline, and is killed past its output cap.
 * Only a file whose first bytes are a SQLite header is opened.
 */

const script = path.join(import.meta.dir, "sqlite-read.child.ts");
const timeoutMs = 10_000;
/** Enough for the largest answer the reader prints: 100 rows of 50 cells of 500 characters. */
const maxOutputBytes = 16 * 1024 * 1024;

const descriptorPaths = existsSync("/proc/self/fd");

/** Whether this server can read databases: it needs prlimit, and /proc for the descriptor. */
const available = () => Bun.which("prlimit") !== null && descriptorPaths;

// Each read opens its own process; two at once leave the rest of the server room.
const limit = createLimiter(
  Math.max(1, Math.min(2, Math.floor(availableParallelism() / 4))),
  16,
  "Nimbus is reading many databases right now. Try again in a moment.",
);

async function isDatabase(file: OpenedArchive) {
  const head = new Uint8Array(16);
  const { bytesRead } = await file.handle.read(head, 0, head.length, 0);
  return (
    FileSignature.identify(head.subarray(0, bytesRead), "").id === "sqlite"
  );
}

/** The reader's one line of JSON, read within the deadline and output cap. */
async function read(
  file: OpenedArchive,
  args: readonly string[],
  signal: AbortSignal,
): Promise<unknown> {
  const child = Bun.spawn(
    [
      "prlimit",
      // Bun reserves far more address space than it uses, so memory is bounded by its data.
      `--data=${512 * 1024 * 1024}`,
      "--cpu=10",
      "--core=0",
      "--nofile=64",
      "--fsize=0",
      "--",
      process.execPath,
      "--smol",
      script,
      `/proc/${process.pid}/fd/${file.handle.fd}`,
      ...args,
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      signal,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        // It writes no files: no transpiler cache, which the file size limit would refuse.
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
    },
  );
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = child.stdout.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > maxOutputBytes) {
      child.kill("SIGKILL");
      await reader.cancel();
      break;
    }
    chunks.push(next.value);
  }
  const code = await child.exited;
  if (signal.aborted) throw signal.reason;
  if (size > maxOutputBytes)
    throw new ArchiveReadFailed(
      `The database reader printed more than ${maxOutputBytes} bytes.`,
    );
  if (child.signalCode !== null || code !== 0)
    throw new ArchiveReadFailed(
      `The database reader ended with ${child.signalCode ?? `code ${code}`}${child.signalCode === "SIGKILL" ? `, after ${timeoutMs} ms at most` : ""}.`,
    );
  if (FileVersion.of(file.stats) !== FileVersion.of(await file.handle.stat()))
    throw new ArchiveChanged(
      "The database changed while it was read. Reload to see the current version.",
    );
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The tables of the database `file`, with their row counts; unreadable when it is not a
 * database or the reader fails on it. Callers check access first: a read takes a slot.
 */
async function tables(
  file: OpenedArchive,
  signal: AbortSignal,
): Promise<DatabaseListing> {
  if (!available() || !(await isDatabase(file))) return { type: "unreadable" };
  try {
    return (
      DatabaseContents.parseListing(
        await limit(() => read(file, ["tables"], signal), signal),
      ) ?? { type: "unreadable" }
    );
  } catch (error) {
    if (signal.aborted || error instanceof ArchiveChanged) throw error;
    console.warn(
      "Nimbus could not list a database's tables. The file is unchanged; it shows as bytes instead.",
      error,
    );
    return { type: "unreadable" };
  }
}

/** The first rows of the table `table` in the database `file`, as `tables` reads it. */
async function rows(
  file: OpenedArchive,
  table: string,
  signal: AbortSignal,
): Promise<DatabaseRows> {
  if (!available() || !(await isDatabase(file))) return { type: "unreadable" };
  try {
    return (
      DatabaseContents.parseRows(
        await limit(() => read(file, ["rows", table], signal), signal),
      ) ?? { type: "unreadable" }
    );
  } catch (error) {
    if (signal.aborted || error instanceof ArchiveChanged) throw error;
    console.warn(
      "Nimbus could not read a database table's rows. The file is unchanged.",
      error,
    );
    return { type: "unreadable" };
  }
}

/** SQLite databases read through a bounded child process. Inputs are untrusted user files. */
export const SqliteContents = { available, tables, rows } as const;
