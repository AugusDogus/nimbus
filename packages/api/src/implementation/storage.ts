import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type {
  CapacityUnavailable,
  FilesystemCapacity,
  UsageUnavailable,
} from "../contracts/storage";

export class Storage extends Context.Service<
  Storage,
  {
    readonly usage: Effect.Effect<number, UsageUnavailable>;
    readonly capacity: (
      directory: string,
    ) => Effect.Effect<FilesystemCapacity | null, CapacityUnavailable>;
  }
>()("@nimbus/api/implementation/storage") {}

export const optionalCapacity = (
  read: ReturnType<Storage["Service"]["capacity"]>,
) =>
  Effect.catchTags(read, { CapacityUnavailable: () => Effect.succeed(null) });

export const report = Effect.fn("Storage.report")(function* (
  directory: string,
) {
  const storage = yield* Storage;
  const usedBytes = yield* storage.usage;
  const capacity = yield* storage.capacity(directory).pipe(optionalCapacity);
  return { usedBytes, capacity };
});
