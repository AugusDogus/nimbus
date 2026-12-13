import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Server } from "@tus/server";
import { getDataRoot } from "@nimbus/api/data-root";
import {
  DriveFailure,
  check,
  driveError,
  driveLayer,
  io,
  runDrive,
} from "@nimbus/api/drive-runtime";
import { replaceContent, type ContentDrive } from "@nimbus/api/file-versions";
import type { FileRequestStore } from "@nimbus/api/file-request";
import { isUploadRefusal, type TusFailure } from "./contracts/uploads";
import * as Uploads from "./implementation/uploads";
import * as Finisher from "./implementation/upload-finisher";
import { UploadStore } from "./upload-store";

export const uploadStagingLifetimeMs = 24 * 60 * 60 * 1000;

const staging = UploadStore.stage(uploadStagingLifetimeMs);
export const uploadStaging = () => runDrive(staging);

export function uploadHandler(make: (store: UploadStore) => Server) {
  let server: Server | undefined;
  return Effect.fn("Uploads.handle")(function* (request: Request) {
    if (!server) {
      const store = yield* staging;
      server = yield* check("initialize tus server", () => make(store));
    }
    const tus = server;
    return yield* io("serve tus request", () => tus.handleWeb(request));
  });
}

export type PublishConflict =
  | { kind: "keep-both" }
  | { kind: "replace"; archivedBy: string };

export type PublishResult =
  | { kind: "published"; path: string; replaced: boolean }
  | { kind: "already-published"; path: string | null };

export const publishedLocationEffect = Effect.fn("Uploads.publishedLocation")(
  function* (store: Pick<UploadStore, "publishedTo">, uploadId: string) {
    const published = yield* io("read upload completion marker", () =>
      store.publishedTo(uploadId),
    );
    if (published === null) return { kind: "unfinished" } as const;
    return {
      kind: "published",
      path: UploadStore.relativeLocation(published),
    } as const;
  },
);

export const publishedLocation = (store: UploadStore, uploadId: string) =>
  runDrive(publishedLocationEffect(store, uploadId));

// external: A crash after publishing and before recording leaves the marker for a resuming HEAD.
export const recordPublishedUploadEffect = Effect.fn(
  "Uploads.recordPublishedUpload",
)(function* (
  store: Pick<UploadStore, "publishedTo" | "getUpload">,
  fileRequests: Pick<FileRequestStore, "finishUpload">,
  uploadId: string,
) {
  const published = yield* publishedLocationEffect(store, uploadId);
  if (published.kind === "unfinished") return;
  const name =
    published.path ??
    (yield* io("read published filename", () => store.getUpload(uploadId)))
      .metadata?.filename ??
    uploadId;
  const now = yield* Clock.currentTimeMillis;
  yield* io("record published upload", () =>
    fileRequests.finishUpload(uploadId, name, now),
  );
});
export const recordPublishedUpload = (
  ...args: Parameters<typeof recordPublishedUploadEffect>
) => runDrive(recordPublishedUploadEffect(...args));

function replaceWithUpload(
  store: UploadStore,
  drive: ContentDrive,
  uploadId: string,
  destination: { absolute: string; relative: string },
  conflict: Extract<PublishConflict, { kind: "replace" }>,
) {
  return store.replaceEffect(uploadId, destination.absolute, (incoming) =>
    replaceContent({
      drive,
      dataRoot: getDataRoot(),
      path: destination.relative,
      incoming,
      archivedBy: conflict.archivedBy,
    }).pipe(
      Effect.catchTags({
        VersionConflict: (cause) =>
          new DriveFailure({ operation: "replace upload", cause }),
      }),
    ),
  );
}

const files = Layer.succeed(Uploads.UploadFiles, {
  mkdir: UploadStore.createFolder,
  location: publishedLocationEffect,
  replace: replaceWithUpload,
});
export const uploads = {
  folders: (...args: Parameters<typeof Uploads.folders>) =>
    Uploads.folders(...args).pipe(Effect.provide(files)),
  commit: (...args: Parameters<typeof Uploads.commit>) =>
    Uploads.commit(...args).pipe(Effect.provide(files)),
  commitRequest: (...args: Parameters<typeof Uploads.commitRequest>) =>
    Uploads.commitRequest(...args).pipe(Effect.provide(files)),
} as const;

const hookFailure = (failure: Effect.Error<Finisher.Hook<unknown>>) =>
  isUploadRefusal(failure)
    ? { status_code: failure.status_code, body: failure.body }
    : driveError(failure);

export const runUploadHook =
  (fail: (failure: unknown) => TusFailure) =>
  <A>(operation: Finisher.Hook<A>) =>
    operation.pipe(
      Effect.provide(driveLayer),
      Effect.mapError((failure) => fail(hookFailure(failure))),
      Effect.runPromise,
    );

export function createUploadFinisher(store: UploadStore) {
  type Publish = (metadata: Finisher.Metadata) => Promise<void>;
  const finisher = Finisher.make(store);
  const wrap = (publish: Publish) => (metadata: Finisher.Metadata) =>
    io("publish staged upload", () => publish(metadata));
  const run = (task: Finisher.Hook<void>) =>
    task.pipe(
      Effect.provide(driveLayer),
      Effect.mapError(hookFailure),
      Effect.runPromise,
    );
  return {
    finish: (id: string, publish: Publish) =>
      run(finisher.finish(id, wrap(publish))),
    recover: (request: Request, id: string, publish: Publish) =>
      run(finisher.recover(request, id, wrap(publish))),
  };
}
