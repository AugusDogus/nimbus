import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import type {
  DeviceRefusal,
  LibraryDenied,
  PairingDenied,
} from "../contracts/library";

export const runLibrary = <A>(work: Effect.Effect<A, DriveFailure>) =>
  work.pipe(
    Effect.mapError((failure) => failure.cause),
    Effect.runPromise,
  );

export const deviceOutcome = <A>(
  work: Effect.Effect<A, DriveFailure | DeviceRefusal>,
) =>
  work.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTags({
      DeviceRefusal: ({ error }) =>
        Effect.succeed({ ok: false as const, error }),
    }),
  );
export const deviceResult = <A>(
  work: Effect.Effect<A, DriveFailure | DeviceRefusal>,
) => runLibrary(deviceOutcome(work));
export const deviceResultSync = <A>(
  work: Effect.Effect<A, DriveFailure | DeviceRefusal>,
) =>
  deviceOutcome(work).pipe(
    Effect.mapError((failure) => failure.cause),
    Effect.runSync,
  );

export const ownerResult = <A>(
  work: Effect.Effect<A, DriveFailure | LibraryDenied>,
) =>
  work.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTags({
      LibraryDenied: ({ error }) =>
        Effect.succeed({ ok: false as const, error }),
    }),
    runLibrary,
  );

export const pairingResult = <A>(
  work: Effect.Effect<A, DriveFailure | PairingDenied>,
) =>
  work.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTags({
      PairingDenied: ({ error }) =>
        Effect.succeed({ ok: false as const, error }),
    }),
    runLibrary,
  );
