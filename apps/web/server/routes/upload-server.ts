import * as Effect from "effect/Effect";
import { Server } from "@tus/server";
import type { Access } from "@nimbus/api/access";
import {
  io,
  type DriveFailure,
  type DriveRefusal,
} from "@nimbus/api/drive-runtime";
import type { ContentDrive } from "@nimbus/api/file-versions";
import type { TusFailure } from "@/server/contracts/uploads";
import * as Finisher from "@/server/implementation/upload-finisher";
import * as Sessions from "@/server/implementation/upload-sessions";
import { runUploadHook, uploads } from "@/server/upload-publish";
import { UploadLocks } from "@/server/upload-locks";
import type { UploadStore } from "@/server/upload-store";

export type { TusFailure };

type Settings = {
  store: UploadStore;
  drive: ContentDrive;
  fail: (failure: unknown) => TusFailure;
};

export function createUploadServer(
  options: Settings & { access: (request: Request) => Promise<Access> },
) {
  return signedInServer({
    ...options,
    access: (request) =>
      io("read upload session", () => options.access(request)),
  });
}

export function signedInServer({
  store,
  drive,
  access,
  fail,
}: Settings & {
  access: (
    request: Request,
  ) => Effect.Effect<Access, DriveFailure | DriveRefusal>;
}) {
  const run = runUploadHook(fail);
  const finisher = Finisher.make(store);
  const publish =
    (request: Request, id: string) => (metadata: Finisher.Metadata) =>
      Sessions.stored(metadata).pipe(
        Effect.flatMap((parsed) =>
          uploads.commit(store, drive, id, parsed, access(request)),
        ),
        Effect.asVoid,
      );
  const incoming = Effect.fn("SignedInUploads.incoming")(function* (
    request: Request,
    id: string,
  ) {
    const current = yield* access(request);
    if (request.method === "POST" || request.method === "OPTIONS" || !id)
      return;
    yield* Sessions.resume(store, current, id);
    yield* finisher.recover(request, id, publish(request, id));
  });
  return new Server({
    path: "/api/upload",
    datastore: store,
    locker: UploadLocks.locker(),
    relativeLocation: true,
    onIncomingRequest: (request, id) => run(incoming(request, id)),
    onUploadCreate: (request, upload) =>
      run(
        access(request).pipe(
          Effect.flatMap((current) =>
            Sessions.create(current, upload.metadata),
          ),
        ),
      ),
    onUploadFinish: (request, upload) =>
      run(
        finisher
          .finish(upload.id, publish(request, upload.id))
          .pipe(Effect.as({})),
      ),
  });
}
