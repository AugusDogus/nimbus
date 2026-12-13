import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import type * as Redacted from "effect/Redacted";
import { lookupAccess, type Access } from "../access";
import type { AuditEvent } from "../audit";
import { DriveRefusal, type DriveFailure } from "../contracts/drive";
import type { createRequest, createShare } from "../contracts/sharing";
import type { DriveStore, DriveUser } from "../drive-store";
import type { FileActivity } from "../file-activity";
import { withMutation } from "../file-mutations";
import { authorize } from "./access";
import { existing, io, resolve } from "./drive";
import { share } from "./home-container-sharing";

export class Sharing extends Context.Service<
  Sharing,
  {
    readonly hash: (
      password: Redacted.Redacted<string>,
    ) => Effect.Effect<string, DriveFailure>;
    readonly audit: (
      user: DriveUser,
      event: Omit<AuditEvent, "actor">,
    ) => Effect.Effect<void, DriveFailure>;
    readonly activity: (
      user: DriveUser,
      path: string,
      activity: FileActivity,
    ) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/api/implementation/sharing") {}

export const requireFutureExpiry = Effect.fn("Sharing.requireFutureExpiry")(
  function* (expiresAt: number | null) {
    if (expiresAt !== null && expiresAt <= (yield* Clock.currentTimeMillis))
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message: "Choose an expiry date in the future.",
      });
  },
);

export const manageablePath = Effect.fn("Sharing.manageablePath")(function* (
  access: Access,
  requested: string,
) {
  const target = yield* resolve(requested);
  yield* authorize(access, target.relative, "admin");
  return target.relative;
});

type Creation =
  | { kind: "link"; input: typeof createShare.Type }
  | { kind: "uploadLink"; input: typeof createRequest.Type };

const publish = Effect.fn("Sharing.publish")(function* (
  drive: DriveStore,
  userId: string,
  path: string,
  creation: Creation,
  passwordHash: string | null,
) {
  const access = yield* lookupAccess(drive, userId);
  yield* authorize(access, path, "admin");
  const target = yield* existing(path);
  if (creation.kind === "uploadLink" && !target.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a folder to receive files.",
    });

  const random = yield* SecureRandom.SecureRandom;
  const link = {
    id: yield* random.uuidV4(),
    token: Base64Url.encode(yield* random.randomBytes(32)),
    path,
    createdBy: access.user.id,
    createdAt: yield* Clock.currentTimeMillis,
    expiresAt: creation.input.expiresAt,
    passwordHash,
  };
  const host = yield* Sharing;
  const details = {
    passwordProtected: passwordHash !== null,
    expiresAt: link.expiresAt,
  };
  if (creation.kind === "link") {
    const { mode, maxDownloads, acknowledgeAllHomeFolders } = creation.input;
    yield* share(
      drive,
      path,
      creation.kind,
      acknowledgeAllHomeFolders,
      io("create public share", () =>
        drive.createShare({ ...link, mode, maxDownloads, downloadCount: 0 }),
      ),
    );
    yield* host.activity(access.user, path, { action: "link_created", mode });
    yield* host.audit(access.user, {
      action: "share.created",
      target: { type: "share", id: link.id, label: path },
      details,
    });
  } else {
    const {
      note,
      maxFiles,
      maxFileBytes,
      maxTotalBytes,
      acknowledgeAllHomeFolders,
    } = creation.input;
    yield* share(
      drive,
      path,
      creation.kind,
      acknowledgeAllHomeFolders,
      io("create file request", () =>
        drive.fileRequests.create({
          ...link,
          note: note || null,
          maxFiles,
          maxFileBytes,
          maxTotalBytes,
        }),
      ),
    );
    yield* host.audit(access.user, {
      action: "file_request.created",
      target: { type: "file_request", id: link.id, label: path },
      details,
    });
  }
  return { token: link.token };
});

export const create = Effect.fn("Sharing.create")(function* (
  drive: DriveStore,
  access: Access,
  creation: Creation,
) {
  const { input } = creation;
  const path = yield* manageablePath(access, input.path);
  yield* requireFutureExpiry(input.expiresAt);
  const host = yield* Sharing;
  const hash = input.password ? yield* host.hash(input.password) : null;
  const userId = access.user.id;
  return yield* withMutation(
    [],
    { userId },
    publish(drive, userId, path, creation, hash),
    { sharing: path },
  );
});
