import * as Effect from "effect/Effect";
import { DriveFailure, check, io } from "@nimbus/api/drive-runtime";
import * as Backups from "./implementation/backups";
import {
  chmod,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { ExclusiveFile } from "./exclusive-file";
import { databaseFile, getConfigRoot, getDatabaseUrl } from "./storage-paths";

/**
 * Online SQLite backups.
 *
 * `VACUUM INTO` writes a consistent, compacted snapshot while the server keeps
 * serving reads and writes. It runs in a separate Bun process: SQLite would
 * otherwise block this process's event loop for the whole copy, and opening
 * the database a second time inside this process risks dropping its locks.
 */
export type BackupFile = { name: string; size: number; createdAt: number };
export type BackupOptions = {
  databaseUrl: string;
  /** Directory holding completed backups, created with owner-only access. */
  directory: string;
  /** Completed backups to keep, newest first. */
  keep: number;
  now?: number;
};

/** `nimbus-<UTC second>.sqlite`, or with `-2`, `-3` … for later backups in the same second. */
const backupName = /^nimbus-(\d{8}T\d{6}Z)(?:-(\d+))?\.sqlite$/;

/** Newest first: by second, then by the number a later backup in that second got. */
function newestFirst(a: string, b: string) {
  const [, aStamp = "", aSeq = "1"] = backupName.exec(a) ?? [];
  const [, bStamp = "", bSeq = "1"] = backupName.exec(b) ?? [];
  if (aStamp !== bStamp) return aStamp < bStamp ? 1 : -1;
  return Number(bSeq) - Number(aSeq);
}

// Runs in its own process with Bun's built-in SQLite, so it needs no package
// resolution and never shares this process's file locks.
const snapshotScript = `
const { Database } = require("bun:sqlite");
const [source, destination] = process.argv.slice(-2);
const database = new Database(source, { readonly: true });
try {
  database.run("PRAGMA busy_timeout = 5000");
  database.query("VACUUM INTO ?").run(destination);
} finally {
  database.close();
}
const copy = new Database(destination, { readonly: true });
try {
  const [check] = copy.query("PRAGMA quick_check").values();
  if (check?.[0] !== "ok") throw new Error("The snapshot failed its integrity check: " + JSON.stringify(check));
} finally {
  copy.close();
}
`;

function stamp(now: number) {
  return new Date(now)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

async function snapshot(databaseUrl: string, destination: string) {
  if (!databaseUrl.startsWith("file:"))
    throw new Error(
      `Backups need a local SQLite database, but DATABASE_URL is "${databaseUrl}". Use a file: URL or back up the remote database with its own tools.`,
    );
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      snapshotScript,
      databaseFile(databaseUrl),
      destination,
    ],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env } },
  );
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(
      `The database snapshot process exited with code ${code}. Earlier backups are unchanged. ${stderr.trim().slice(-2000)}`,
    );
}

async function list(directory: string): Promise<BackupFile[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  }
  const backups = await Promise.all(
    names
      .filter((name) => backupName.test(name))
      .map(async (name) => {
        const details = await stat(path.join(directory, name));
        return { name, size: details.size, createdAt: details.mtimeMs };
      }),
  );
  return backups.sort((a, b) => newestFirst(a.name, b.name));
}

const listEffect = (directory: string) =>
  io("list backups", () => list(directory));

async function syncFile(location: string) {
  const handle = await open(location, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const backupFailure = (message: string) =>
  new DriveFailure({ operation: "create backup", cause: new Error(message) });

function createEffect({ databaseUrl, directory, keep, now }: BackupOptions) {
  const location = (name: string) => path.join(directory, name);
  const lock = `${directory}.lock`;
  return Backups.create(keep, now).pipe(
    Effect.provideService(Backups.Backups, {
      prepare: io("secure backup directory", async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
      }),
      lock: check("lock backups", () => ExclusiveFile.acquire(lock)).pipe(
        Effect.flatMap((held) => {
          if (held.ok)
            return Effect.succeed(check("unlock backups", held.value.release));
          if (held.error.kind === "held") return Effect.succeed(null);
          return Effect.fail(
            backupFailure(
              `Nimbus could not lock its backups at ${lock} (${held.error.reason}). Earlier backups are unchanged. Check that the config root is writable.`,
            ),
          );
        }),
      ),
      names: io("read backup directory", () => readdir(directory)),
      list: listEffect(directory),
      name: (time, seq) =>
        `nimbus-${stamp(time)}${seq === 1 ? "" : "-" + seq}.sqlite`,
      remove: (name) =>
        io("remove backup", () => rm(location(name), { force: true })),
      snapshot: (name) =>
        io("snapshot SQLite", () => snapshot(databaseUrl, location(name))),
      publish: (partial, name) =>
        io("publish backup", async () => {
          const source = location(partial);
          await chmod(source, 0o600);
          await syncFile(source);
          await rename(source, location(name));
          await syncFile(directory);
        }),
      details: (name) =>
        io("stat backup", async () => {
          const details = await stat(location(name));
          return { name, size: details.size, createdAt: details.mtimeMs };
        }),
      invalidRetention: (value) =>
        backupFailure(
          `Backups to keep must be a positive whole number, not ${value}.`,
        ),
      busy: backupFailure(
        `Another Nimbus server has been backing up the database for over ${Backups.lockWaitMs / 60_000} minutes, so this backup gave up. Earlier backups are unchanged; it is tried again later.`,
      ),
    }),
  );
}

const runBackup = <A>(effect: Effect.Effect<A, DriveFailure>) =>
  effect.pipe(
    Effect.mapError((failure) => failure.cause),
    Effect.runPromise,
  );

const create = (options: BackupOptions) => runBackup(createEffect(options));

/** The absolute path of a completed backup, or null for any other name. */
function file(directory: string, name: string) {
  return backupName.test(name) ? path.join(directory, name) : null;
}

/**
 * Serialize backups in this process: scheduled and manual requests share one
 * running job instead of competing for disk bandwidth.
 */
function scheduler(
  options: () => Omit<BackupOptions, "now">,
  intervalMs: number,
) {
  const { run, runIfDue } = Backups.scheduler(
    options,
    intervalMs,
    createEffect,
    listEffect,
  );
  return {
    runEffect: run,
    runIfDueEffect: runIfDue,
    run: () => runBackup(run()),
    runIfDue: (now?: number) => runBackup(runIfDue(now)),
  };
}

export const Backup = {
  create,
  createEffect,
  list,
  listEffect,
  file,
  scheduler,
} as const;

let scheduled: ReturnType<typeof scheduler> | null = null;

/** Completed backups to keep, from NIMBUS_BACKUP_KEEP (default 7). */
export function backupsToKeep(value = process.env.NIMBUS_BACKUP_KEEP) {
  if (value === undefined || value === "") return 7;
  const keep = Number(value);
  if (!Number.isInteger(keep) || keep < 1)
    throw new Error(
      `NIMBUS_BACKUP_KEEP must be a whole number of at least 1, not "${value}". Set it to how many daily database backups to keep.`,
    );
  return keep;
}

/** The process-wide daily backup job, shared by the scheduler and Back up now. */
export function backups() {
  scheduled ??= scheduler(
    () => ({
      databaseUrl: getDatabaseUrl(),
      directory: path.join(getConfigRoot(), "backups"),
      keep: backupsToKeep(),
    }),
    24 * 60 * 60 * 1000,
  );
  return scheduled;
}
