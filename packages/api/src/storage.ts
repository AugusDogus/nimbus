import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { UsageUnavailable } from "./contracts/storage";
import { readCapacity } from "./filesystem-capacity";
import * as Storage from "./implementation/storage";
import { driveUsage } from "./search-service";

const layer = Layer.succeed(Storage.Storage, {
  usage: Effect.tryPromise({
    try: () => driveUsage(),
    catch: (cause) => new UsageUnavailable({ cause }),
  }),
  capacity: readCapacity,
});

export const storageReport = (directory: string) =>
  Storage.report(directory).pipe(
    Effect.provide(layer),
    // external: Preserve the worker's original tRPC error and filesystem cause for the middleware.
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
