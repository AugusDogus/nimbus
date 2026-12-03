import type { Database } from "./connection";

/** A synchronous transaction, as drizzle hands one to a `transaction` callback. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Writes that commit together. Every commit waits for the disk (an fsync of the WAL), on the
 * thread that serves requests, so a batch of a few hundred moves, each with a commit or two of
 * its own, used to block that thread for seconds. `run` queues a write instead; once the event
 * loop turns, the writes queued meanwhile run in one transaction, each in a savepoint of its
 * own, and each caller's promise settles once that transaction has committed. A caller awaits
 * its write as before, so whatever it does next, such as a rename that a crash must find
 * recorded, still happens only after its write is on disk.
 *
 * A write that throws rolls back only its savepoint and rejects only its caller. If the
 * transaction itself fails, nothing in it was kept and every write in it is rejected. Writes run
 * until `budgetMs` has passed, then the rest wait for the next turn of the event loop, so a large
 * group never blocks the thread for long.
 *
 * Each write must be synchronous, like any transaction callback here: its savepoint is released
 * as soon as it returns, so work a returned promise does later would land outside it, kept even
 * if it then failed. The type refuses a write returning a promise, and one returning any
 * thenable is rolled back and rejected. A write whose constraints SQLite checks only at commit
 * (deferred foreign keys) must not use a group either: its violation fails the whole
 * transaction, and every other write in it with it.
 */
export type GroupCommit = {
  run<T>(write: (tx: Transaction) => Synchronous<T>): Promise<T>;
};

/** What a synchronous write returns: never a promise. */
export type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

/** Thrown for a write that returned a thenable: what it does after returning is not part of it. */
export class AsynchronousWrite extends Error {
  override name = "AsynchronousWrite";
  constructor() {
    super(
      "A grouped database write returned a promise, so its later work would have run outside its savepoint. Its changes were rolled back. Make the write synchronous, or use its own transaction.",
    );
  }
}

const isThenable = (value: unknown) =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

type Queued = {
  /** Run the write in a savepoint; returns how to settle its caller once the transaction commits. */
  apply: (tx: Transaction) => () => void;
  /** The transaction failed as a whole. */
  fail: (error: unknown) => void;
};

/** Time spent running writes before a group commits, leaving the rest for the next turn. */
const defaultBudgetMs = 20;

function create(
  database: Database,
  { budgetMs = defaultBudgetMs }: { budgetMs?: number } = {},
): GroupCommit {
  let queue: Queued[] = [];
  let scheduled = false;

  function flush() {
    scheduled = false;
    const started = performance.now();
    let taken = 0;
    const settles: (() => void)[] = [];
    try {
      database.transaction((tx) => {
        for (const queued of queue) {
          taken++;
          settles.push(queued.apply(tx));
          if (performance.now() - started >= budgetMs) break;
        }
      });
    } catch (error) {
      // When the transaction could not even begin, it failed for every write waiting for it.
      const failed = taken ? taken : queue.length;
      for (const queued of queue.slice(0, failed)) queued.fail(error);
      queue = queue.slice(failed);
      schedule();
      return;
    }
    queue = queue.slice(taken);
    for (const settle of settles) settle();
    schedule();
  }

  function schedule() {
    if (scheduled || !queue.length) return;
    scheduled = true;
    setImmediate(flush);
  }

  return {
    run<T>(write: (tx: Transaction) => Synchronous<T>) {
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      queue.push({
        apply(tx) {
          try {
            const value = tx.transaction((savepoint) => {
              const written = write(savepoint);
              if (isThenable(written)) {
                // Its own later failure is answered by the rejection below, not left unhandled.
                Promise.resolve(written).catch(() => {});
                throw new AsynchronousWrite();
              }
              return written;
            });
            return () => resolve(value);
          } catch (error) {
            return () => reject(error);
          }
        },
        fail: reject,
      });
      schedule();
      return promise;
    },
  };
}

/** One group per database, so writes from every store on it commit together. */
const groups = new WeakMap<Database, GroupCommit>();

function of(database: Database) {
  let group = groups.get(database);
  if (!group) {
    group = create(database);
    groups.set(database, group);
  }
  return group;
}

export const GroupCommit = { create, of } as const;
