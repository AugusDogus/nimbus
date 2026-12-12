import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "../contracts/drive";
import type { MutationCredentials } from "../file-mutations";
import type { HeldScope, Release } from "../path-locks";

export class Mutations extends Context.Service<
  Mutations,
  {
    readonly acquire: (
      scopes: readonly [HeldScope, ...HeldScope[]],
    ) => Effect.Effect<Release, DriveFailure>;
    readonly unlocked: (
      paths: readonly string[],
      credentials: MutationCredentials,
    ) => Effect.Effect<void, DriveFailure>;
    readonly precondition: Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/api/implementation/mutations") {}

export const hold = Effect.fn("Mutations.hold")(function* <A, E, R>(
  scopes: readonly [HeldScope, ...HeldScope[]],
  operation: Effect.Effect<A, E, R>,
) {
  const host = yield* Mutations;
  return yield* Effect.acquireUseRelease(
    host.acquire(scopes),
    () => Effect.uninterruptible(operation),
    (release) => Effect.sync(release),
  );
});

export const commit = Effect.fn("Mutations.commit")(function* <A, E, R>(
  scopes: readonly [HeldScope, ...HeldScope[]],
  paths: readonly string[],
  credentials: MutationCredentials,
  operation: Effect.Effect<A, E, R>,
) {
  const host = yield* Mutations;
  return yield* hold(
    scopes,
    host
      .unlocked(paths, credentials)
      .pipe(Effect.andThen(host.precondition), Effect.andThen(operation)),
  );
});
