import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { DeviceRefusal } from "../contracts/library";
import type { LibraryScope } from "../libraries/library-access";
import type { OpenedSource } from "../libraries/library-catalog";
import { LibraryApiError } from "../libraries/library-api-error";
import type { LibraryThrottleRule } from "../libraries/library-throttle";
import type { PairedDevice, DeviceAuth } from "../libraries/paired-devices";
import type { Transfer } from "../libraries/transfers";
import type { RateLimitDecision } from "../rate-limit";

type Read<A> = Effect.Effect<A, DriveFailure>;

export class DeviceRequests extends Context.Service<
  DeviceRequests,
  {
    readonly now: () => number;
    readonly epoch: () => Read<number>;
    readonly scope: (
      device: PairedDevice,
    ) => Effect.Effect<LibraryScope, DriveFailure | DeviceRefusal>;
    readonly hit: (id: string, rule: LibraryThrottleRule) => RateLimitDecision;
    readonly byGrant: (id: string) => DeviceAuth;
    readonly touch: (device: PairedDevice) => void;
    readonly version: (id: string) => number | null;
    readonly reaches: (
      scope: LibraryScope,
      itemId: string,
      source?: OpenedSource | null,
    ) => boolean;
    readonly begin: (
      deviceId: string,
      libraryId: string,
    ) => { transfer: Transfer; end: () => void };
  }
>()("@nimbus/web/server/implementation/library-requests/DeviceRequests") {}

type WatchedAnswer =
  | { kind: "library" }
  | { kind: "item"; itemId: string }
  | { kind: "source"; itemId: string; source: () => OpenedSource | null };

const disconnected =
  "The device was disconnected from Nimbus, so the transfer was stopped.";
const gone =
  "This file is no longer in the device's library, so the transfer was stopped.";

export const watch = Effect.fn("LibraryTransfers.watch")(function* (
  scope: LibraryScope,
  watched: WatchedAnswer,
) {
  const store = yield* DeviceRequests;
  const { device, library } = scope;
  const { transfer, end } = store.begin(device.id, library.id);
  let checkedAt = store.now();
  let epoch = yield* store.epoch().pipe(Effect.onError(() => Effect.sync(end)));
  let version = library.updatedAt;
  const allowed = Effect.fn("LibraryTransfers.allowed")(function* () {
    if (transfer.stopped !== null) return transfer.stopped;
    const current = yield* store.epoch();
    const latest = yield* check("read library version", () =>
      store.version(library.id),
    );
    if (transfer.stopped !== null) return transfer.stopped;
    if (
      !transfer.recheck &&
      current === epoch &&
      latest === version &&
      (watched.kind === "library" || store.now() - checkedAt < 1000)
    )
      return null;
    transfer.recheck = false;
    checkedAt = store.now();
    epoch = current;
    if (latest === null) return disconnected;
    version = latest;
    const still = yield* check("check device grant", () =>
      store.byGrant(device.id),
    );
    if (!still.ok) return disconnected;
    const now = yield* store
      .scope(still.device)
      .pipe(Effect.catchTags({ DeviceRefusal: () => Effect.succeed(null) }));
    if (!now || transfer.stopped !== null) return disconnected;
    if (watched.kind === "library")
      return "Access to the device's library changed, so the answer was worked out again.";
    const reaches = yield* check("check device source", () =>
      store.reaches(
        now,
        watched.itemId,
        watched.kind === "source" ? watched.source() : undefined,
      ),
    );
    return reaches ? null : gone;
  });
  return { allowed, done: end };
});

const release = (active: { done: () => void }) => Effect.sync(active.done);
export const watching = <A, E, R>(
  scope: LibraryScope,
  watched: WatchedAnswer,
  use: (active: {
    allowed: () => Read<string | null>;
  }) => Effect.Effect<A, E, R>,
) => Effect.acquireUseRelease(watch(scope, watched), use, release);

export const cancel = (response: Response) => {
  const { body } = response;
  return body
    ? io("cancel library response", () => body.cancel())
    : Effect.void;
};

type Answer = (
  device: PairedDevice,
  scope: LibraryScope,
) => Effect.Effect<Response, DriveFailure | DeviceRefusal, DeviceRequests>;
type RequestPolicy = {
  identify: () => DeviceAuth;
  rule: LibraryThrottleRule;
  watch?: { itemId: string | null };
};

const authorize = Effect.fn("DeviceRequests.authorize")(function* (
  policy: RequestPolicy,
) {
  const store = yield* DeviceRequests;
  const auth = yield* check("authenticate paired device", policy.identify);
  if (!auth.ok) return yield* new DeviceRefusal({ error: auth.error });
  const limit = yield* check("check device rate limit", () =>
    store.hit(auth.device.id, policy.rule),
  );
  if (!limit.allowed)
    return yield* new DeviceRefusal({
      error: LibraryApiError.rateLimited(limit.retryAfterSeconds),
    });
  return yield* store.scope(auth.device);
});

const answer = Effect.fn("DeviceRequests.answer")(function* (
  scope: LibraryScope,
  policy: RequestPolicy,
  respond: Answer,
) {
  const reply = respond(scope.device, scope).pipe(
    Effect.catchTags({
      DeviceRefusal: ({ error }) =>
        Effect.succeed(LibraryApiError.response(error)),
    }),
  );
  if (!policy.watch) return yield* reply;
  const { itemId } = policy.watch;
  return yield* watching(
    scope,
    itemId === null ? { kind: "library" } : { kind: "item", itemId },
    Effect.fn("DeviceRequests.recheck")(function* (active) {
      const response = yield* reply;
      if (response.status >= 400) return response;
      const refused = yield* active
        .allowed()
        .pipe(Effect.tapError(() => cancel(response)));
      if (refused === null) return response;
      yield* cancel(response);
      if (itemId === null) return null;
      return LibraryApiError.response({
        code: "item_not_found",
        message:
          "This item is not in the library any more. Reload the library to see what is there.",
      });
    }),
  );
});

const changed = (message: string) =>
  new DeviceRefusal({
    error: { code: "service_unavailable", message, retryAfterSeconds: 1 },
  });

export const asDevice = Effect.fn("DeviceRequests.asDevice")(function* (
  policy: RequestPolicy,
  respond: Answer,
) {
  const store = yield* DeviceRequests;
  for (let attempt = 0; ; attempt++) {
    const scope = yield* authorize(policy);
    const response = yield* answer(scope, policy, respond);
    if (!response) {
      if (attempt === 0) continue;
      return yield* changed(
        "Access to this library changed while Nimbus answered. Try again in a moment.",
      );
    }
    const final = yield* check("confirm paired device access", () => {
      const still = policy.identify();
      if (!still.ok) return still.error;
      if (still.device.id !== scope.device.id)
        return {
          code: "token_revoked" as const,
          message: "This device was disconnected from Nimbus. Pair it again.",
        };
      if (store.version(scope.library.id) !== scope.library.updatedAt)
        return "changed" as const;
      if (response.status < 400) store.touch(scope.device);
      return null;
    }).pipe(Effect.tapError(() => cancel(response)));
    if (final === null) return response;
    yield* cancel(response);
    if (final !== "changed") return yield* new DeviceRefusal({ error: final });
    if (attempt > 0)
      return yield* changed(
        "This library was changed while Nimbus answered. Try again in a moment.",
      );
  }
});
