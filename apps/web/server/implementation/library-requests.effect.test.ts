import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { accessFor } from "@nimbus/api/access";
import { DeviceRequests, asDevice } from "./library-requests";
import type { DeviceAuth } from "../libraries/paired-devices";
import { Transfers } from "../libraries/transfers";

const device = {
  id: "d",
  ownerId: "owner",
  libraryId: "l",
  name: "tv",
  lastUsedAt: 0,
  idleDeadline: 1000,
  tokenHash: "hash",
};
const scope = {
  device,
  library: { id: "l", title: "Books", updatedAt: 1, catalogChangedAt: 1 },
  access: accessFor(
    {
      id: "owner",
      name: "Owner",
      role: "user",
      email: "owner@example.test",
      banned: false,
    },
    [],
  ),
  folders: ["books"],
};
const identify = (): DeviceAuth => ({ ok: true, device });

function fixture(overrides: Partial<DeviceRequests["Service"]> = {}) {
  const events: string[] = [];
  const store: DeviceRequests["Service"] = {
    now: () => 0,
    epoch: () => Effect.succeed(1),
    scope: () => Effect.succeed(scope),
    hit: () => ({ allowed: true }),
    byGrant: identify,
    touch: () => events.push("touch"),
    version: () => 1,
    reaches: () => true,
    begin: Transfers.begin,
    ...overrides,
  };
  const run = (respond: Parameters<typeof asDevice>[1], auth = identify) =>
    asDevice(
      { identify: auth, rule: "perDevice", watch: { itemId: null } },
      respond,
    ).pipe(Effect.provideService(DeviceRequests, store));
  return { events, run };
}

it.effect("a failed epoch read releases the transfer before answering", () =>
  Effect.gen(function* () {
    const offline = new DriveFailure({
      operation: "access epoch",
      cause: "offline",
    });
    const { events, run } = fixture({ epoch: () => offline });
    const error = yield* Effect.flip(
      run(() => Effect.die("unexpected answer")),
    );
    expect(error).toBe(offline);
    expect(Transfers.size).toBe(0);
    expect(events).toEqual([]);
  }),
);

it.effect(
  "revocation during a read cancels the body and leaves the idle deadline untouched",
  () =>
    Effect.gen(function* () {
      const { events, run } = fixture();
      let auth: DeviceAuth = identify();
      const result = yield* Effect.flip(
        run(
          () =>
            Effect.sync(() => {
              auth = {
                ok: false,
                error: { code: "token_revoked", message: "Disconnected" },
              };
              return new Response(
                new ReadableStream({
                  cancel() {
                    events.push("cancel");
                  },
                }),
              );
            }),
          () => auth,
        ),
      );
      expect(result).toMatchObject({ error: { code: "token_revoked" } });
      expect(events).toEqual(["cancel"]);
      expect(Transfers.size).toBe(0);
    }),
);

it.effect("an interrupted library answer releases its transfer", () =>
  Effect.gen(function* () {
    const { events, run } = fixture();
    const started = yield* Deferred.make<void>();
    const request = yield* run(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    expect(Transfers.size).toBe(1);
    yield* Fiber.interrupt(request);
    expect(Transfers.size).toBe(0);
    expect(events).toEqual([]);
  }),
);

it.effect(
  "a changed epoch reruns a library read once and counts the final 304",
  () =>
    Effect.gen(function* () {
      let epoch = 1;
      const { events, run } = fixture({ epoch: () => Effect.succeed(epoch) });
      const result = yield* run(() =>
        Effect.sync(() => {
          events.push("answer");
          epoch = 2;
          return new Response(null, { status: 304 });
        }),
      );
      expect(result.status).toBe(304);
      expect(events).toEqual(["answer", "answer", "touch"]);
      expect(Transfers.size).toBe(0);
    }),
);
