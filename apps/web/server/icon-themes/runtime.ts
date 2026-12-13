import * as Effect from "effect/Effect";
import type { DriveFailure, DriveRefusal } from "@nimbus/api/drive-runtime";
import type { LibraryResult } from "./icon-theme-library";

export const runLibrary = <A>(
  effect: Effect.Effect<A, DriveFailure | DriveRefusal>,
): Promise<LibraryResult<A>> =>
  effect.pipe(
    Effect.map((value) => ({ ok: true, value }) as const),
    Effect.catchTags({
      DriveRefusal: ({ message }) =>
        Effect.succeed({ ok: false, error: message } as const),
    }),
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
