import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import type { HashResult } from "../contracts/details";
import { FileVersion } from "../file-version";
import { unchanged, withFile } from "./media-file";
import { makeLimiter } from "./preview-jobs";

export const HASH_LIMIT_BYTES = 16 * 1024 ** 3;

class Digest extends Context.Service<
  Digest,
  Effect.Effect<HashResult, DriveFailure>
>()("@nimbus/web/server/implementation/file-hash/Digest") {}

export const make = Effect.fn("FileHash.make")(function* (
  hash: (
    fd: number,
    signal: AbortSignal,
  ) => Effect.Effect<string, DriveFailure>,
) {
  const limit = makeLimiter(
    1,
    8,
    "Nimbus is computing other checksums right now. Try again in a moment.",
  );
  const cache = yield* Cache.makeWith(() => Effect.flatten(Digest), {
    capacity: 2000,
    requireServicesAt: "lookup",
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value.kind === "ready"
        ? Duration.infinity
        : Duration.zero,
  });

  const compute = Effect.fn("FileHash.compute")(function* (
    file: OpenedDriveFile,
    signal: AbortSignal,
  ): Effect.fn.Return<HashResult, DriveFailure> {
    const sha256 = yield* hash(file.handle.fd, signal);
    if (!(yield* unchanged(file))) return { kind: "changed" };
    return { kind: "ready", sha256 };
  });

  const admitted = Effect.fn("FileHash.admitted")(function* (
    key: string,
    file: OpenedDriveFile,
    signal: AbortSignal,
  ): Effect.fn.Return<HashResult, DriveFailure> {
    const completedWhileQueued = yield* Cache.getSuccess(cache, key);
    if (Option.isSome(completedWhileQueued))
      return (yield* unchanged(file))
        ? completedWhileQueued.value
        : { kind: "changed" };
    return yield* Cache.get(cache, key).pipe(
      Effect.provideService(Digest, compute(file, signal)),
    );
  });

  const of = Effect.fn("FileHash.of")(function* (
    relative: string,
    absolute: string,
    signal?: AbortSignal,
  ) {
    return yield* withFile(absolute, (file) =>
      Effect.gen(function* () {
        if (file.stats.size > HASH_LIMIT_BYTES)
          return { kind: "too-large", limit: HASH_LIMIT_BYTES } as const;
        const key = relative + "\0" + FileVersion.of(file.stats);
        const known = yield* Cache.getSuccess(cache, key);
        if (Option.isSome(known)) return known.value;
        const caller = signal ?? (yield* Effect.abortSignal);
        return yield* limit(admitted(key, file, caller), caller);
      }).pipe(Effect.scoped),
    );
  });
  return { of };
});
