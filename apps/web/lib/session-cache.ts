import type { Database as SQLite, Statement } from "bun:sqlite";
import { z } from "zod";

/**
 * What a session lookup must show for its answer to be kept: a signed-in session, when it ends,
 * and that no administrator is acting in it. An impersonated session is looked up every time,
 * because its lookup marks the request's audit events with the administrator (see nimbusAudit).
 */
const keepable = z.object({
  session: z.object({
    expiresAt: z.coerce.date(),
    impersonatedBy: z.null().optional(),
  }),
});

type Entry<T> = {
  value: T;
  /** The session epoch read before the lookup that found `value`. */
  epoch: number;
  /** When that lookup started; the entry is used until `ttlMs` after it. */
  lookedUpAt: number;
  /** When the session itself ends. */
  endsAt: number;
};

/** A session lookup for a request's headers, answered from memory while that is provably current. */
export type SessionCache<T> = { get(headers: Headers): Promise<T> };

export type SessionCacheOptions<T> = {
  /** The real lookup: Better Auth's getSession for these headers. */
  lookup: (headers: Headers) => Promise<T>;
  /** The session epoch now, read from the shared database (see `SessionCache.epochOf`). */
  epoch: () => number;
  now?: () => number;
  /** How long an answer is kept at most, even while the epoch stands still. */
  ttlMs?: number;
  /** Answers kept at most; past it the memo starts over. */
  maxEntries?: number;
};

/**
 * Remembers each signed-in session a request's cookies found, so a burst of requests looks it up
 * once instead of each time. An answer is reused only while all of these hold:
 *
 * - the session epoch (migration 0030) still has the value read before the lookup. Database
 *   triggers move it with every change to a session or an account, in the same transaction, by
 *   whatever process writes: a sign-out, revoked session, disabled or removed account, password
 *   reset, or role change on either server during an update handover ends the reuse at the next
 *   request on both, since each reads the epoch from the shared database before every answer;
 * - the session has not ended (`expiresAt`), as Better Auth would check;
 * - it was looked up less than `ttlMs` ago, a bound on whatever else could differ;
 * - the request sends exactly the same Cookie header, the only input Better Auth reads.
 *
 * Answers without a session are never kept, so a session created later is found at once, and an
 * impersonated session is looked up every time (see `keepable`). Kept answers are shared between
 * requests and must not be changed. A server's memo lives as long as its process: a database
 * restored from a backup is only ever opened by a server started after it.
 */
function create<T>({
  lookup,
  epoch,
  now = Date.now,
  ttlMs = SessionCache.ttlMs,
  maxEntries = SessionCache.maxEntries,
}: SessionCacheOptions<T>): SessionCache<T> {
  const entries = new Map<string, Entry<T>>();
  let seenEpoch: number | null = null;
  return {
    async get(headers) {
      const cookie = headers.get("cookie");
      if (!cookie) return lookup(headers);
      const current = epoch();
      // Every answer kept before a change is stale after it.
      if (current !== seenEpoch) {
        entries.clear();
        seenEpoch = current;
      }
      const at = now();
      const kept = entries.get(cookie);
      if (
        kept &&
        kept.epoch === current &&
        at < kept.lookedUpAt + ttlMs &&
        at < kept.endsAt
      )
        return kept.value;
      if (kept) entries.delete(cookie);
      const value = await lookup(headers);
      const found = keepable.safeParse(value);
      if (found.success) {
        if (entries.size >= maxEntries) entries.clear();
        entries.set(cookie, {
          value,
          epoch: current,
          lookedUpAt: at,
          endsAt: found.data.session.expiresAt.getTime(),
        });
      }
      return value;
    },
  };
}

/**
 * The session epoch as the database holds it now: one indexed read of a one-row table, through a
 * statement compiled at the first read, once the server has migrated the database.
 */
function epochOf(sqlite: SQLite): () => number {
  let read: Statement<{ value: number }, []> | null = null;
  return () => {
    read ??= sqlite.query(
      "SELECT value FROM nimbus_session_epoch WHERE id = 0",
    );
    const row = read.get();
    if (!row)
      throw new Error(
        "The nimbus_session_epoch row is missing, so Nimbus cannot tell whether a session it looked up before still stands, and refused the request. Restart Nimbus to rerun its migrations; no data was changed.",
      );
    return row.value;
  };
}

export const SessionCache = {
  /** Short enough that nothing the epoch does not cover could outlive a few requests. */
  ttlMs: 5_000,
  maxEntries: 10_000,
  create,
  epochOf,
} as const;
