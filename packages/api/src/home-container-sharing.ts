import { TRPCError } from "@trpc/server";
import * as Effect from "effect/Effect";
import type { DriveStore } from "./drive-store";
import {
  DriveFailure,
  type DriveRefusal,
  type PathError,
} from "./contracts/drive";
import {
  sharingKinds,
  type HomesExposure,
  type HomesExposureRefusal,
  type SharingKind,
} from "./contracts/home-container-sharing";
import { driveError } from "./drive-runtime";
import * as Policy from "./implementation/home-container-sharing";

export { sharingKinds, type HomesExposure, type SharingKind };

export { acknowledgementSchema } from "./contracts/home-container-sharing";
/** A refused share, typed so callers and tests can tell it from other refusals. */
export class HomesExposureError extends TRPCError {
  constructor(
    readonly exposure: Exclude<HomesExposure, { kind: "none" }>,
    message: string,
  ) {
    super({
      code: exposure.kind === "refused" ? "FORBIDDEN" : "PRECONDITION_FAILED",
      message,
    });
    this.name = "HomesExposureError";
  }
}

export const mapHomesExposure = <A, R>(
  program: Effect.Effect<
    A,
    DriveFailure | DriveRefusal | PathError | HomesExposureRefusal,
    R
  >,
) =>
  program.pipe(
    Effect.catchTags({
      HomesExposureRefusal: (error) =>
        new DriveFailure({
          operation: "check home sharing policy",
          cause: new HomesExposureError(error.exposure, error.message),
        }),
    }),
  );

export const HomeContainerSharing = {
  setAllowed: (store: DriveStore, allowed: boolean, by: string) =>
    Policy.setAllowed(store, allowed, by).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
} as const;
