import * as Record from "effect/Record";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  type DriveFailure,
  DriveRefusal,
  authorize,
  io,
  resolve,
  Drive,
} from "@nimbus/api/drive-runtime";
import type { Access } from "@nimbus/api/access";
import { fileNameSchema } from "@nimbus/api/file-name";
import type { FileRequest, FileRequestUpload } from "@nimbus/api/file-request";
import type { Upload } from "@tus/server";
import { UploadMetadata, UploadRefusal } from "../contracts/uploads";
import type { UnlockStage } from "../unlock-cookie";
import type { UploadStore } from "../upload-store";
import type { Metadata } from "./upload-finisher";
import { folderOnly } from "./uploads";
import * as Links from "./links";
import { reserve } from "./reservations";

const validId = /^[a-f0-9]{32}$/;
const present = (metadata: Metadata) =>
  Record.filter(metadata ?? {}, (value) => value !== null);

export const stored = (
  metadata: Metadata,
): Effect.Effect<UploadMetadata, DriveRefusal> => {
  const parsed = UploadMetadata.safeParse(present(metadata));
  if (!parsed.success)
    return new DriveRefusal({
      code: "BAD_REQUEST",
      message: "This upload's stored details are invalid. Start a new upload.",
    });
  return Effect.succeed(parsed.data);
};

export const create = Effect.fn("UploadSessions.create")(function* (
  access: Access,
  metadata: Metadata,
) {
  const parsed = UploadMetadata.safeParse({
    ...present(metadata),
    owner: access.user.id,
  });
  if (!parsed.success)
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message:
        "Choose file and folder names without slashes or reserved names, then upload again.",
    });
  const target = yield* resolve(parsed.data.targetPath);
  yield* authorize(access, target.relative, "write");
  yield* folderOnly(target.relative);
  return { metadata: { ...parsed.data, targetPath: target.relative } };
});

export const resume = Effect.fn("UploadSessions.resume")(function* (
  store: Pick<UploadStore, "getUpload">,
  access: Access,
  id: string,
) {
  if (!validId.test(id))
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "This upload identifier is invalid. Start a new upload.",
    });
  const upload = yield* io("read upload ownership", () => store.getUpload(id));
  if (upload.metadata?.owner !== access.user.id)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message: "This upload belongs to another user.",
    });
  const target = yield* resolve(upload.metadata.targetPath ?? "");
  yield* authorize(access, target.relative, "write");
});

export class RequestUploads extends Context.Service<
  RequestUploads,
  {
    readonly read: (
      id: string,
    ) => Effect.Effect<FileRequestUpload | null, DriveFailure>;
    readonly hash: (
      request: Request,
    ) => Effect.Effect<string | null, DriveFailure>;
    readonly unlocked: (
      link: FileRequest,
      request: Request,
      stage: UnlockStage,
    ) => Effect.Effect<boolean, DriveFailure>;
    readonly limit: (
      request: Request,
      id: string,
    ) => Effect.Effect<void, DriveFailure | UploadRefusal>;
    readonly maxActive: number;
  }
>()("@nimbus/web/server/implementation/upload-sessions/RequestUploads") {}

const unlocked = Effect.fn("UploadSessions.unlocked")(function* (
  request: Request,
  lookup: Links.Lookup,
  stage: UnlockStage,
) {
  const host = yield* RequestUploads;
  const active = yield* Links.upload(lookup);
  if (!(yield* host.unlocked(active.request, request, stage)))
    return yield* new UploadRefusal({
      status_code: 401,
      body: "Enter this link's password before uploading.",
    });
  return active.request;
});

export const reserved = Effect.fn("UploadSessions.reserved")(function* (
  request: Request,
  id: string,
  stage: UnlockStage,
) {
  if (!validId.test(id))
    return yield* new UploadRefusal({
      status_code: 400,
      body: "This upload identifier is invalid. Start the upload again.",
    });
  const host = yield* RequestUploads;
  const upload = yield* host.read(id);
  if (!upload || upload.uploaderHash !== (yield* host.hash(request)))
    return yield* new UploadRefusal({
      status_code: 404,
      body: "This upload expired or was cancelled. Start it again.",
    });
  return yield* unlocked(request, { id: upload.requestId }, stage);
});

export const createRequest = Effect.fn("UploadSessions.createRequest")(
  function* (
    request: Request,
    upload: Pick<Upload, "metadata" | "id" | "size">,
  ) {
    const host = yield* RequestUploads;
    const uploaderHash = yield* host.hash(request);
    if (!uploaderHash)
      return yield* new UploadRefusal({
        status_code: 401,
        body: "Reload the upload page, then add the file again.",
      });
    const link = yield* unlocked(
      request,
      { token: upload.metadata?.request ?? "" },
      "arriving",
    );
    yield* host.limit(request, link.id);
    const name = fileNameSchema.safeParse(upload.metadata?.filename);
    if (!name.success)
      return yield* new UploadRefusal({
        status_code: 400,
        body: "Rename the file without slashes or reserved names, then upload it again.",
      });
    const drive = yield* Drive;
    const root = drive.root();
    yield* reserve(
      { id: upload.id, requestId: link.id, uploaderHash, size: upload.size },
      {
        staging: root,
        destination: drive.join(root, link.path),
        maxFileBytes: link.maxFileBytes,
        maxActive: host.maxActive,
      },
    );
    return { metadata: { filename: name.data, request: link.id } };
  },
);
