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

export { DriveFailure, DriveRefusal, PathError } from "./contracts/drive";
export { authorize, authorizeAdmin } from "./implementation/access";
export { driveLayer };
export { readableFile } from "./implementation/versions";
export {
  Drive,
  io,
  check,
  existing,
  resolve,
  entry,
} from "./implementation/drive";

const isDriveFailure = Schema.is(DriveFailure);
const isVersionConflict = Schema.is(VersionConflict);

export const driveError = (
  failure: DriveFailure | DriveRefusal | PathError | VersionConflict,
) =>
  isDriveFailure(failure)
    ? failure.cause
    : isVersionConflict(failure)
      ? failure
      : new TRPCError({ code: failure.code, message: failure.message });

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
