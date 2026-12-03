import { describe, expect, test } from "bun:test";
import { createTestDatabase } from "../server/db/testing";
import { SessionCache } from "./session-cache";

type Found = {
  session: { id: string; expiresAt: Date; impersonatedBy?: string | null };
  user: { id: string };
} | null;

/** A memo over a lookup that answers `answer()` and counts its calls, with a clock and an epoch to move. */
function harness(answer: () => Found = () => signedIn()) {
  const state = { epoch: 0, now: 1_000_000, lookups: 0 };
  const cache = SessionCache.create<Found>({
    lookup: async () => {
      state.lookups += 1;
      return answer();
    },
    epoch: () => state.epoch,
    now: () => state.now,
    ttlMs: 5_000,
    maxEntries: 3,
  });
  return { cache, state };
}

const signedIn = (endsIn = 60_000, impersonatedBy?: string | null): Found => ({
  session: {
    id: "s1",
    expiresAt: new Date(1_000_000 + endsIn),
    ...(impersonatedBy !== undefined && { impersonatedBy }),
  },
  user: { id: "u1" },
});
const as = (cookie: string) => new Headers({ cookie });

describe("SessionCache", () => {
  test("a session found once is reused for the same cookies", async () => {
    const { cache, state } = harness();
    const first = await cache.get(as("a=1"));
    expect(await cache.get(as("a=1"))).toBe(first);
    expect(state.lookups).toBe(1);
  });

  test("other cookies, or none, are looked up", async () => {
    const { cache, state } = harness();
    await cache.get(as("a=1"));
    await cache.get(as("a=2"));
    await cache.get(new Headers());
    await cache.get(new Headers());
    expect(state.lookups).toBe(4);
  });

  test("any change to the session epoch ends every reuse", async () => {
    const { cache, state } = harness();
    await cache.get(as("a=1"));
    await cache.get(as("a=2"));
    state.epoch += 1;
    await cache.get(as("a=1"));
    await cache.get(as("a=2"));
    expect(state.lookups).toBe(4);
  });

  test("an answer found while the epoch moved is not reused", async () => {
    const state = { epoch: 0, lookups: 0 };
    const cache = SessionCache.create<Found>({
      lookup: async () => {
        state.lookups += 1;
        // A change commits between reading the epoch and the lookup finishing.
        state.epoch += 1;
        return signedIn();
      },
      epoch: () => state.epoch,
      now: () => 1_000_000,
    });
    await cache.get(as("a=1"));
    await cache.get(as("a=1"));
    expect(state.lookups).toBe(2);
  });

  test("a session is looked up again once it ends or the answer is older than the bound", async () => {
    const { cache, state } = harness(() => signedIn(2_000));
    await cache.get(as("a=1"));
    state.now += 1_999;
    await cache.get(as("a=1"));
    expect(state.lookups).toBe(1);
    state.now += 1;
    await cache.get(as("a=1"));
    expect(state.lookups).toBe(2);

    const bounded = harness();
    await bounded.cache.get(as("a=1"));
    bounded.state.now += 4_999;
    await bounded.cache.get(as("a=1"));
    bounded.state.now += 1;
    await bounded.cache.get(as("a=1"));
    expect(bounded.state.lookups).toBe(2);
  });

  test("no session, and an impersonated one, are never kept", async () => {
    const none = harness(() => null);
    await none.cache.get(as("a=1"));
    await none.cache.get(as("a=1"));
    expect(none.state.lookups).toBe(2);

    const impersonated = harness(() => signedIn(60_000, "admin-1"));
    await impersonated.cache.get(as("a=1"));
    await impersonated.cache.get(as("a=1"));
    expect(impersonated.state.lookups).toBe(2);

    const own = harness(() => signedIn(60_000, null));
    await own.cache.get(as("a=1"));
    await own.cache.get(as("a=1"));
    expect(own.state.lookups).toBe(1);
  });

  test("past its size the memo starts over", async () => {
    const { cache, state } = harness();
    for (const cookie of ["a=1", "a=2", "a=3", "a=4"])
      await cache.get(as(cookie));
    await cache.get(as("a=1"));
    expect(state.lookups).toBe(5);
  });
});

describe("SessionCache.epochOf", () => {
  test("reads the epoch the migrations keep", () => {
    const { sqlite } = createTestDatabase();
    const epoch = SessionCache.epochOf(sqlite);
    expect(epoch()).toBe(0);
    sqlite.run("UPDATE nimbus_session_epoch SET value = 7");
    expect(epoch()).toBe(7);
    sqlite.close();
  });

  test("a session row replaced in place ends a remembered answer", async () => {
    const { sqlite } = createTestDatabase();
    const now = Date.now();
    sqlite.run(
      "INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES ('sam', 'Sam', 'sam@example.test', 'user', ?, ?)",
      [now, now],
    );
    const writeSession = (verb: "INSERT" | "REPLACE", expiresAt: number) =>
      sqlite.run(
        `${verb} INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES ('s1', 't1', 'sam', ?, ?, ?)`,
        [expiresAt, now, now],
      );
    writeSession("INSERT", now + 60_000);
    let lookups = 0;
    const cache = SessionCache.create<Found>({
      lookup: async () => {
        lookups += 1;
        return signedIn();
      },
      epoch: SessionCache.epochOf(sqlite),
      now: () => 1_000_000,
    });
    await cache.get(as("a=1"));
    await cache.get(as("a=1"));
    expect(lookups).toBe(1);
    // REPLACE deletes the old row without firing delete triggers, then inserts.
    writeSession("REPLACE", now);
    await cache.get(as("a=1"));
    expect(lookups).toBe(2);
    sqlite.close();
  });
});
