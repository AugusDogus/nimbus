import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TRPCError } from "@trpc/server";
import {
  DriveFailure,
  type DriveRefusal,
  type PathError,
} from "./contracts/drive";
import { VersionConflict } from "./contracts/versions";
import type { Drive } from "./implementation/drive";
import { driveLayer } from "./safe-path";

export { DriveFailure, DriveRefusal } from "./contracts/drive";
export { io, check, existing, resolve } from "./implementation/drive";

const isDriveFailure = Schema.is(DriveFailure);
const isVersionConflict = Schema.is(VersionConflict);

export const driveError = (
  error: DriveFailure | DriveRefusal | PathError | VersionConflict,
) =>
  isDriveFailure(error)
    ? error.cause
    : isVersionConflict(error)
      ? error
      : new TRPCError({ code: error.code, message: error.message });

export const runDrive = <A>(
  program: Effect.Effect<
    A,
    DriveFailure | DriveRefusal | PathError | VersionConflict,
    Drive
  >,
) =>
  program.pipe(
    Effect.provide(driveLayer),
    Effect.mapError(driveError),
    Effect.runPromise,
  );
