import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { UsageUnavailable } from "./contracts/storage";
import { readCapacity } from "./filesystem-capacity";
import * as Storage from "./implementation/storage";
import { driveUsageEffect } from "./search-service";

const layer = Layer.succeed(Storage.Storage, {
  usage: driveUsageEffect.pipe(
    Effect.mapError(({ cause }) => new UsageUnavailable({ cause })),
  ),
  capacity: readCapacity,
});

export const storageReportEffect = (directory: string) =>
  Storage.report(directory).pipe(Effect.provide(layer));

export const storageReport = (directory: string) =>
  storageReportEffect(directory).pipe(
    // external: Preserve the worker's original tRPC error and filesystem cause for the middleware.
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
