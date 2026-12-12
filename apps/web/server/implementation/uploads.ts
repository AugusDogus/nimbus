import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  type FileRequest,
  type FileRequestStore,
} from "@nimbus/api/file-request";
import * as Links from "./links";
import type { Access } from "@nimbus/api/access";
import {
  DriveRefusal,
  type DriveFailure,
  check,
  existing,
  io,
  resolve,
} from "@nimbus/api/drive-runtime";
import { publishFileEvent } from "@nimbus/api/file-events";
import { ActivityActor, FileActivityQueue } from "@nimbus/api/file-activity";
import {
  requireUnlocked,
  withMutation,
  type MutationCredentials,
} from "@nimbus/api/file-mutations";
import type { ContentDrive } from "@nimbus/api/file-versions";
import { numberedName } from "@nimbus/api/numbered-name";
import { isFsError } from "@nimbus/api/safe-path";
import { VacantPath } from "@nimbus/api/vacant-path";
import type { UploadStore } from "../upload-store";
import type {
  PublishConflict,
  PublishResult,
  publishedLocation,
} from "../upload-publish";
import type { UploadMetadata } from "../routes/upload-commit";

type Host = {
  readonly mkdir: (directory: string) => Promise<unknown>;
  readonly location: typeof publishedLocation;
  readonly replace: (
    store: UploadStore,
    drive: ContentDrive,
    id: string,
    target: { relative: string; absolute: string },
    conflict: Extract<PublishConflict, { kind: "replace" }>,
  ) => Promise<void>;
};

type Publication = {
  readonly store: UploadStore;
  readonly drive: ContentDrive;
  readonly uploadId: string;
  readonly filename: string;
  readonly folder: string;
  readonly conflict: PublishConflict;
  readonly credentials: MutationCredentials;
  readonly requireWrite: (
    relative: string,
  ) => Effect.Effect<void, DriveRefusal | DriveFailure>;
  readonly actor: ActivityActor;
};

const join = (parent: string, name: string) =>
  parent ? `${parent}/${name}` : name;
const optionalEntry = (path: string) =>
  existing(path).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );
const folderOnly = Effect.fn("Uploads.folder")(function* (path: string) {
  const parent = yield* existing(path);
  if (!parent.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Upload destination must be a folder.",
    });
});
const changed = Effect.fn("Uploads.changed")(function* (
  path: string,
  event: "change" | "rename",
) {
  const ts = yield* Clock.currentTimeMillis;
  yield* check("publish upload event", () =>
    publishFileEvent({ path, event, ts }),
  );
});

export function make(host: Host) {
  const folders = Effect.fn("Uploads.folders")(function* (
    drive: Pick<
      ContentDrive,
      "claimVacant" | "caseVariants" | "hasRecordsNear"
    >,
    access: Access,
    base: string,
    folder: string,
    userId: string,
  ) {
    let current = base;
    for (const segment of folder ? folder.split("/") : []) {
      current = join(current, segment);
      const target = yield* resolve(current);
      const item = yield* optionalEntry(current);
      if (item?.stats.isDirectory()) continue;
      if (item)
        return yield* new DriveRefusal({
          code: "CONFLICT",
          message: `A file named “${segment}” is in the way of this folder upload. Rename it or upload into another folder.`,
        });
      yield* check("authorize upload folder", () =>
        access.require(target.relative, "write"),
      );
      yield* check("check upload folder locks", () =>
        requireUnlocked([target.relative], { userId }),
      );
      yield* io("claim upload folder", () => VacantPath.claim(drive, target));
      yield* io("create upload folder", () => host.mkdir(target.absolute)).pipe(
        Effect.catchIf(
          (error) => isFsError(error.cause, "EEXIST"),
          () => Effect.void,
        ),
      );
      yield* changed(target.absolute, "rename");
    }
    return current;
  });

  const publish = Effect.fn("Uploads.publish")(function* (input: Publication) {
    const {
      store,
      drive,
      uploadId,
      filename,
      folder,
      conflict,
      credentials,
      requireWrite,
      actor,
    } = input;
    yield* requireWrite(folder);
    yield* folderOnly(folder);
    const published = yield* io("read publication marker", () =>
      host.location(store, uploadId),
    );
    if (published.kind === "published")
      return { kind: "already-published", path: published.path } as const;
    for (let index = 0; ; index++) {
      const target = yield* resolve(
        join(folder, numberedName(filename, index, true)),
      );
      yield* requireWrite(target.relative);
      yield* check("check upload locks", () =>
        requireUnlocked([target.relative], credentials),
      );
      const item = yield* optionalEntry(target.relative);
      const replaced = item !== null && conflict.kind === "replace";
      if (replaced) {
        if (!item.stats.isFile())
          return yield* new DriveRefusal({
            code: "CONFLICT",
            message: `A folder named “${filename}” already exists here. Uploads cannot replace folders; rename the file or keep both.`,
          });
        yield* io("replace file with upload", () =>
          host.replace(store, drive, uploadId, target, conflict),
        );
      } else {
        if (item) {
          if (
            !(yield* io("check previous publication", () =>
              store.isPublishedAt(uploadId, target.absolute),
            ))
          )
            continue;
        } else {
          const claim = yield* io("claim upload destination", () =>
            VacantPath.claim(drive, target),
          );
          if (claim.kind === "occupied") continue;
        }
        const retry = yield* io("publish completed upload", () =>
          store.publish(uploadId, target.absolute),
        ).pipe(
          Effect.as(false),
          Effect.catchIf(
            (error) => isFsError(error.cause, "EEXIST"),
            () => Effect.succeed(true),
          ),
        );
        if (retry) continue;
      }
      yield* changed(target.absolute, replaced ? "change" : "rename");
      yield* check("record upload activity", () =>
        FileActivityQueue.record(target.relative, actor, {
          action: replaced ? "replaced" : "uploaded",
        }),
      );
      return {
        kind: "published",
        path: target.relative,
        replaced,
      } satisfies PublishResult;
    }
  }, Effect.uninterruptible);

  const commit = Effect.fn("Uploads.commit")(function* (
    store: UploadStore,
    drive: ContentDrive,
    id: string,
    metadata: UploadMetadata,
    authorize: () => Promise<Access>,
  ) {
    const destination = yield* resolve(metadata.targetPath);
    const transfer = Effect.gen(function* () {
      const access = yield* io("reload upload permissions", authorize);
      const userId = access.user.id;
      if (userId !== metadata.owner)
        return yield* new DriveRefusal({
          code: "FORBIDDEN",
          message: "This upload belongs to another user.",
        });
      const target = yield* resolve(metadata.targetPath);
      yield* check("authorize upload target", () =>
        access.require(target.relative, "write"),
      );
      yield* folderOnly(target.relative);
      const folder = yield* folders(
        drive,
        access,
        target.relative,
        metadata.folder,
        userId,
      );
      return yield* publish({
        store,
        drive,
        uploadId: id,
        filename: metadata.filename,
        folder,
        conflict:
          metadata.conflict === "replace"
            ? { kind: "replace", archivedBy: userId }
            : { kind: "keep-both" },
        credentials: { userId },
        requireWrite: (relative) =>
          check("authorize upload destination", () =>
            access.require(relative, "write"),
          ),
        actor: ActivityActor.of(access.user),
      });
    });
    return yield* withMutation([], { userId: metadata.owner }, transfer, {
      within: [destination.relative],
    });
  });
  const commitRequest = Effect.fn("Uploads.commitRequest")(function* (
    store: UploadStore,
    drive: ContentDrive & {
      fileRequests: Pick<FileRequestStore, "finishUpload">;
    },
    id: string,
    filename: string,
    request: FileRequest,
  ) {
    // external: Acquire the current folder again if the link moved while waiting for its lock.
    let folder = request.path;
    for (;;) {
      const transfer = Effect.gen(function* () {
        const { request: current, owner } = yield* Links.upload({
          id: request.id,
        });
        if (current.path !== folder) return current.path;
        const result = yield* publish({
          store,
          drive,
          uploadId: id,
          filename,
          folder,
          conflict: { kind: "keep-both" },
          credentials: { userId: owner.user.id },
          requireWrite: (relative) =>
            owner.can(relative, "write")
              ? Effect.void
              : new DriveRefusal({
                  code: "NOT_FOUND",
                  message: "This upload link is no longer available.",
                }),
          actor: ActivityActor.link,
        });
        // external: A retry after publication must still settle the ledger exactly once.
        const now = yield* Clock.currentTimeMillis;
        yield* io("record file request upload", () =>
          drive.fileRequests.finishUpload(id, result.path ?? filename, now),
        );
        return null;
      });
      const moved = yield* withMutation(
        [],
        { userId: request.createdBy },
        transfer,
        { within: [folder] },
      );
      if (moved === null) return;
      folder = moved;
    }
  });
  return { folders, commit, commitRequest };
}
