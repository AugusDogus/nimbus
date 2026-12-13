import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Pairings, review, decide } from "./library-pairing";

const session = { userId: "u", sessionId: "s", impersonatedBy: null };
const approve = {
  pairingId: "p",
  ticket: "ticket",
  decision: { kind: "approve" as const, libraryId: "l" },
};

function fixture(overrides: Partial<Pairings["Service"]> = {}) {
  const events: string[] = [];
  const store: Pairings["Service"] = {
    now: () => 100,
    hit: () =>
      Effect.sync(() => {
        events.push("hit");
        return { allowed: true as const };
      }),
    pending: () => Effect.die("unexpected lookup"),
    verify: () => Effect.succeed(true),
    available: () =>
      Effect.sync(() => {
        events.push("library");
        return true;
      }),
    decide: () =>
      Effect.sync(() => {
        events.push("decide");
        return { deviceName: "tv" };
      }),
    audit: () =>
      Effect.sync(() => {
        events.push("audit");
      }),
    ...overrides,
  };
  return { events, provide: Effect.provideService(Pairings, store) };
}

it.effect(
  "impersonation is refused before counting or reading a pairing code",
  () =>
    Effect.gen(function* () {
      const { events, provide } = fixture();
      const failure = yield* review(
        { ...session, impersonatedBy: "admin" },
        "B7KD-M4Q9",
        "local",
      ).pipe(provide, Effect.flip);
      expect(failure).toMatchObject({ error: { kind: "forbidden" } });
      expect(events).toEqual([]);
    }),
);

it.effect(
  "an expired ticket counts against the limit but never looks up the library",
  () =>
    Effect.gen(function* () {
      const { events, provide } = fixture({
        verify: () => Effect.succeed(false),
      });
      const failure = yield* decide(session, approve, "local").pipe(
        provide,
        Effect.flip,
      );
      expect(failure).toMatchObject({ error: { kind: "forbidden" } });
      expect(events).toEqual(["hit"]);
    }),
);

it.effect(
  "an already decided pairing cannot be audited as a new approval",
  () =>
    Effect.gen(function* () {
      const { events, provide } = fixture({
        decide: () => Effect.undefined,
      });
      const failure = yield* decide(session, approve, "local").pipe(
        provide,
        Effect.flip,
      );
      expect(failure).toMatchObject({ error: { kind: "not_found" } });
      expect(events).toEqual(["hit", "library"]);
    }),
);
