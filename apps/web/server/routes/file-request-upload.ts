import { EVENTS, Server } from "@tus/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { check, io } from "@nimbus/api/drive-runtime";
import { fileNameSchema } from "@nimbus/api/file-name";
import { fileRequestMaxBytes } from "@nimbus/api/file-request";
import { readCapacity } from "@nimbus/api/filesystem-capacity";
import { RateLimiter } from "@/server/rate-limit";
import { linksLayer } from "@/server/link-access";
import { UploadRefusal } from "@/server/contracts/uploads";
import * as Finisher from "@/server/implementation/upload-finisher";
import * as Sessions from "@/server/implementation/upload-sessions";
import {
  Reservations,
  type ReservationDenied,
} from "@/server/implementation/reservations";
import {
  FileRequestLimits,
  isFileRequestUnlocked,
  Uploader,
  uploaderAddress,
} from "@/server/file-request-access";
import { httpDriveStore, serveHttp } from "@/server/http-files";
import { UploadLocks } from "@/server/upload-locks";
import { tusFailure } from "@/server/tus-failure";
import {
  runUploadHook,
  uploads,
  recordPublishedUploadEffect,
  uploadHandler,
} from "@/server/upload-publish";

const fail = (status_code: number, body: string) =>
  new UploadRefusal({ status_code, body });
const reservations = Layer.succeed(Reservations, {
  capacity: readCapacity,
  reserve: (upload, options) =>
    io("reserve file request quota", () =>
      httpDriveStore.fileRequests.reserve(upload, options),
    ),
});

const refusals = {
  undeclared: fail(400, "Declare the file size when starting the upload."),
  oversize: fail(413, "This file is larger than the link allows."),
  "no-space": fail(
    507,
    "The server does not have enough free space for this file. Tell the person who sent the link.",
  ),
  "file-limit": fail(413, "This link has received all the files it accepts."),
  "byte-limit": fail(
    413,
    "This file would exceed the total size the link accepts.",
  ),
  busy: fail(
    429,
    "Too many uploads are in progress on this link. Wait for some to finish, then try again.",
  ),
  unavailable: fail(404, "This upload link has expired or been revoked."),
} satisfies Record<ReservationDenied["reason"], ReturnType<typeof fail>>;

const limit = Effect.fn("RequestUploads.limit")(function* (
  request: Request,
  id: string,
) {
  const decisions = yield* check("apply upload limits", () => {
    const client = uploaderAddress(request);
    return [
      FileRequestLimits.uploadsPerClientAndLink.consume(`${client} ${id}`),
      FileRequestLimits.uploadsPerClient.consume(client),
      FileRequestLimits.uploadsPerLink.consume(id),
    ];
  });
  for (const decision of decisions)
    if (!decision.allowed)
      return yield* fail(
        429,
        `Too many uploads right now. Try again in ${RateLimiter.seconds(decision.retryAfterSeconds)}.`,
      );
});
const requests = Layer.succeed(Sessions.RequestUploads, {
  read: (id) =>
    io("read upload reservation", () =>
      httpDriveStore.fileRequests.getUpload(id),
    ),
  hash: (request) =>
    check("identify upload browser", () => Uploader.hash(request)),
  unlocked: (link, request, stage) =>
    check("verify upload password cookie", () =>
      isFileRequestUnlocked(link, request, stage),
    ),
  limit,
  maxActive: FileRequestLimits.maxActiveUploads,
});
const live = Layer.merge(requests, linksLayer);
const creation = Layer.merge(live, reservations);
const run = runUploadHook(tusFailure);

const handle = uploadHandler((store) => {
  const finisher = Finisher.make(store);
  const publish = (request: Request, id: string) =>
    Effect.fn("RequestUploads.publish")(function* (
      metadata: Finisher.Metadata,
    ) {
      const link = yield* Sessions.reserved(request, id, "admitted");
      const filename = yield* check("parse stored upload name", () =>
        fileNameSchema.parse(metadata?.filename),
      );
      yield* uploads.commitRequest(store, httpDriveStore, id, filename, link);
    }, Effect.provide(live));
  const incoming = Effect.fn("RequestUploads.incoming")(function* (
    request: Request,
    id: string,
  ) {
    if (request.method === "POST" || request.method === "OPTIONS") return;
    yield* Sessions.reserved(request, id, "arriving");
    if (request.method === "HEAD")
      yield* recordPublishedUploadEffect(
        store,
        httpDriveStore.fileRequests,
        id,
      );
    yield* finisher.recover(request, id, publish(request, id));
  });
  const server = new Server({
    path: "/api/file-request/upload",
    datastore: store,
    locker: UploadLocks.locker(),
    relativeLocation: true,
    maxSize: fileRequestMaxBytes,
    onIncomingRequest: (request, id) =>
      run(incoming(request, id).pipe(Effect.provide(live))),
    onUploadCreate: (request, upload) =>
      run(
        Sessions.createRequest(request, upload).pipe(
          Effect.provide(creation),
          Effect.catchTags({
            ReservationDenied: ({ reason }) => refusals[reason],
          }),
        ),
      ),
    onUploadFinish: (request, upload) =>
      run(
        finisher
          .finish(upload.id, publish(request, upload.id))
          .pipe(Effect.as({})),
      ),
  });
  server.on(EVENTS.POST_TERMINATE, (_request, _response, id) => {
    void io("release cancelled upload quota", () =>
      httpDriveStore.fileRequests.releaseUpload(id),
    ).pipe(
      Effect.catchTags({
        DriveFailure: ({ cause }) =>
          Effect.logError(
            `Nimbus could not release the quota of cancelled file request upload ${id}. It lapses within a day.`,
            cause,
          ),
      }),
      Effect.runPromise,
    );
  });
  return server;
});
const handler = (request: Request) => serveHttp(handle(request));
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
