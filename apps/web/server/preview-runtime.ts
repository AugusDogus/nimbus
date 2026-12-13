import * as Effect from "effect/Effect";
import { type DriveFailure, driveError } from "@nimbus/api/drive-runtime";

/** Preserve the native exceptions expected by callers of the Promise API. */
export const previewPromise =
  <Args extends unknown[], A>(
    operation: (...args: Args) => Effect.Effect<A, DriveFailure>,
  ) =>
  (...args: Args) =>
    operation(...args).pipe(Effect.mapError(driveError), Effect.runPromise);
