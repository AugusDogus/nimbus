import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { check, type DriveFailure } from "@nimbus/api/drive-runtime";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import type { MediaDetails } from "../contracts/media";
import type { Place } from "../exif";
import { FileVersion } from "../file-version";
import type { MediaCache } from "../media-cache";
import { unchanged, withFile } from "./media-file";

export type Read = { details: MediaDetails; place: Place | null };

class HeaderRead extends Context.Service<
  HeaderRead,
  Effect.Effect<Read, DriveFailure>
>()("@nimbus/web/server/implementation/file-details/HeaderRead") {}

export const makeCache = Effect.fn("FileDetails.makeCache")(function* () {
  const cache = yield* Cache.makeWith(() => Effect.flatten(HeaderRead), {
    capacity: 2000,
    requireServicesAt: "lookup",
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value.details.kind !== "none"
        ? Duration.infinity
        : Duration.zero,
  });
  return {
    lookup: (key: string, read: Effect.Effect<Read, DriveFailure>) =>
      Cache.get(cache, key).pipe(
        Effect.provideService(HeaderRead, read),
        Effect.uninterruptible,
      ),
    clear: Cache.invalidateAll(cache),
  };
});

export const make = Effect.fn("FileDetails.make")(function* (
  read: (
    relative: string,
    file: OpenedDriveFile,
  ) => Effect.Effect<Read, DriveFailure>,
  warn: (message: string, cause: unknown) => void,
) {
  const cache = yield* makeCache();
  const fromOpened = (relative: string, file: OpenedDriveFile) =>
    cache.lookup(
      relative + "\0" + FileVersion.of(file.stats),
      read(relative, file),
    );

  const of = Effect.fn("FileDetails.of")(function* (
    relative: string,
    absolute: string,
  ) {
    return yield* withFile(absolute, (file) => fromOpened(relative, file));
  });

  const fromFile = Effect.fn("FileDetails.fromFile")(function* (
    relative: string,
    file: OpenedDriveFile,
    store: Pick<MediaCache, "get" | "put"> | undefined,
  ) {
    const version = FileVersion.of(file.stats);
    const hit = yield* check("load media cache", () =>
      store?.get(relative, version),
    ).pipe(
      Effect.catch(({ cause }) =>
        Effect.sync(() => {
          warn(
            "Nimbus could not read the media cache. Reading the file directly.",
            cause,
          );
          return undefined;
        }),
      ),
    );
    if (hit) return hit;
    const { details } = yield* fromOpened(relative, file);
    if (store && details.kind !== "none")
      yield* unchanged(file).pipe(
        Effect.flatMap((current) =>
          current
            ? check("save media cache", () =>
                store.put(relative, version, details),
              )
            : Effect.void,
        ),
        Effect.catch(({ cause }) =>
          Effect.sync(() =>
            warn(
              "Nimbus could not cache the preview details. The preview is still available.",
              cause,
            ),
          ),
        ),
      );
    return details;
  });

  const media = Effect.fn("FileDetails.media")(function* (
    relative: string,
    absolute: string,
    store: Pick<MediaCache, "get" | "put"> | undefined,
  ) {
    return yield* withFile(absolute, (file) => fromFile(relative, file, store));
  });

  const versioned = Effect.fn("FileDetails.versioned")(function* (
    relative: string,
    absolute: string,
    store: Pick<MediaCache, "get" | "put"> | undefined,
  ) {
    return yield* withFile(absolute, (file) =>
      fromFile(relative, file, store).pipe(
        Effect.map((details) => ({
          details,
          etag: FileVersion.etag(file.stats),
        })),
      ),
    );
  });
  return { of, media, versioned, clear: cache.clear };
});
