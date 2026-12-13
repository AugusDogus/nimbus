import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import { makeAdmission } from "./mcp-upload-claims";

function fixture() {
  const events: string[] = [];
  const record = {
    reserve: () => {
      events.push("reserved");
      return { kind: "reserved" } as const;
    },
    commit: () => {
      events.push("committed");
    },
    release: () => {
      events.push("released");
    },
  };
  return { events, record, withClaim: makeAdmission() };
}

it.effect(
  "releases an interrupted upload so the same path can be retried",
  () =>
    Effect.gen(function* () {
      const { events, record, withClaim } = fixture();
      const started = yield* Deferred.make<void>();
      const first = yield* withClaim("link", record, () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      yield* withClaim("link", record, (claim) =>
        claim.kind === "reserved" ? claim.commit() : Effect.die(claim),
      );
      expect(events).toEqual(["reserved", "released", "reserved", "committed"]);
    }),
);

it.effect("keeps a committed upload claimed if later work fails", () =>
  Effect.gen(function* () {
    const { events, record, withClaim } = fixture();
    const error = yield* withClaim("link", record, (claim) =>
      claim.kind === "reserved"
        ? claim.commit().pipe(Effect.andThen(Effect.fail("retention")))
        : Effect.die(claim),
    ).pipe(Effect.flip);
    expect(error).toBe("retention");
    expect(events).toEqual(["reserved", "committed"]);
  }),
);

it.effect("leaves another process's active upload untouched", () =>
  Effect.gen(function* () {
    const { events, record, withClaim } = fixture();
    const result = yield* withClaim(
      "link",
      { ...record, reserve: () => ({ kind: "running" }) },
      (claim) => Effect.succeed(claim.kind),
    );
    expect(result).toBe("running");
    expect(events).toEqual([]);
  }),
);
