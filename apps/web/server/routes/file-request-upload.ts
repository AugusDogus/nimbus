import path from "node:path";
import { RateLimiter } from "@/server/rate-limit";
import { EVENTS, Server } from "@tus/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { io, runDrive } from "@nimbus/api/drive-runtime";
import { linksLayer } from "@/server/link-access";
import {
  Reservations,
  reserve,
  type ReservationDenied,
} from "@/server/implementation/reservations";
import { getDataRoot } from "@nimbus/api/data-root";
import { fileNameSchema } from "@nimbus/api/file-name";
import { fileRequestMaxBytes } from "@nimbus/api/file-request";
import { readCapacity } from "@nimbus/api/filesystem-capacity";
import {
  activeFileRequest,
  FileRequestLimits,
  isFileRequestUnlocked,
  Uploader,
  uploaderAddress,
} from "@/server/file-request-access";
import { httpDriveStore, httpError } from "@/server/http-files";
import { UploadLocks } from "@/server/upload-locks";
import { tusFailure } from "@/server/tus-failure";
import {
  createUploadFinisher,
  uploads,
  recordPublishedUpload,
  uploadStaging,
} from "@/server/upload-publish";

const fail = (status_code: number, body: string) => ({ status_code, body });
const locked = () => fail(401, "Enter this link's password before uploading.");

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

/**
 * Anonymous tus endpoint for file requests. It shares the signed-in upload
 * staging store and publish step; only authorization differs. Each upload is
 * bound to its uploader's browser, and uploaders can never read anything back.
 */
let server: Server | undefined;

async function reservedUpload(request: Request, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id))
    throw fail(
      400,
      "This upload identifier is invalid. Start the upload again.",
    );
  const upload = await httpDriveStore.fileRequests.getUpload(id);
  // Uploads of other browsers are indistinguishable from missing ones.
  if (!upload || upload.uploaderHash !== Uploader.hash(request))
    throw fail(404, "This upload expired or was cancelled. Start it again.");
  const active = await activeFileRequest({ id: upload.requestId });
  if (!isFileRequestUnlocked(active.request, request)) throw locked();
  return { upload, ...active };
}

async function getServer() {
  if (server) return server;
  const store = await uploadStaging();
  const finisher = createUploadFinisher(store);
  /** Publish upload `id`; the caller holds its lock (see createUploadFinisher). */
  const publish = async (
    request: Request,
    id: string,
    filename: string | null | undefined,
  ) => {
    const { request: fileRequest } = await reservedUpload(request, id);
    await runDrive(
      uploads
        .commitRequest(
          store,
          httpDriveStore,
          id,
          fileNameSchema.parse(filename),
          fileRequest,
        )
        .pipe(Effect.provide(linksLayer)),
    );
  };
  server = new Server({
    path: "/api/file-request/upload",
    datastore: store,
    // Shared with every server process, so two never write one upload at once.
    locker: UploadLocks.locker(),
    relativeLocation: true,
    maxSize: fileRequestMaxBytes,
    async onIncomingRequest(request, id) {
      if (request.method === "POST" || request.method === "OPTIONS") return;
      try {
        await reservedUpload(request, id);
        if (request.method === "HEAD")
          await recordPublishedUpload(store, httpDriveStore.fileRequests, id);
        await finisher.recover(request, id, (metadata) =>
          publish(request, id, metadata?.filename),
        );
      } catch (error) {
        throw tusFailure(error);
      }
    },
    async onUploadCreate(request, upload) {
      try {
        const uploaderHash = Uploader.hash(request);
        if (!uploaderHash)
          throw fail(401, "Reload the upload page, then add the file again.");
        const token = upload.metadata?.request ?? "";
        const { request: fileRequest } = await activeFileRequest({ token });
        if (!isFileRequestUnlocked(fileRequest, request)) throw locked();
        const client = uploaderAddress(request);
        for (const decision of [
          FileRequestLimits.uploadsPerClientAndLink.consume(
            `${client} ${fileRequest.id}`,
          ),
          FileRequestLimits.uploadsPerClient.consume(client),
          FileRequestLimits.uploadsPerLink.consume(fileRequest.id),
        ])
          if (!decision.allowed)
            throw fail(
              429,
              `Too many uploads right now. Try again in ${RateLimiter.seconds(decision.retryAfterSeconds)}.`,
            );
        const name = fileNameSchema.safeParse(upload.metadata?.filename);
        if (!name.success)
          throw fail(
            400,
            "Rename the file without slashes or reserved names, then upload it again.",
          );
        const root = getDataRoot();
        await reserve(
          {
            id: upload.id,
            requestId: fileRequest.id,
            uploaderHash,
            size: upload.size,
          },
          {
            staging: root,
            destination: path.join(root, fileRequest.path),
            maxFileBytes: fileRequest.maxFileBytes,
            maxActive: FileRequestLimits.maxActiveUploads,
          },
        ).pipe(
          Effect.provide(reservations),
          Effect.catchTags({
            ReservationDenied: ({ reason }) => Effect.fail(refusals[reason]),
            DriveFailure: ({ cause }) => Effect.fail(tusFailure(cause)),
          }),
          Effect.runPromise,
        );
        return { metadata: { filename: name.data, request: fileRequest.id } };
      } catch (error) {
        throw tusFailure(error);
      }
    },
    async onUploadFinish(request, upload) {
      try {
        await finisher.finish(upload.id, (metadata) =>
          publish(request, upload.id, metadata?.filename),
        );
      } catch (error) {
        throw tusFailure(error);
      }
      return {};
    },
  });
  server.on(EVENTS.POST_TERMINATE, (_request, _response, id) => {
    void httpDriveStore.fileRequests
      .releaseUpload(id)
      .catch((error: unknown) =>
        console.error(
          `Nimbus could not release the quota of cancelled file request upload ${id}. It lapses within a day.`,
          error,
        ),
      );
  });
  return server;
}

async function handler(request: Request) {
  try {
    return await (await getServer()).handleWeb(request);
  } catch (error) {
    return httpError(error);
  }
}
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
