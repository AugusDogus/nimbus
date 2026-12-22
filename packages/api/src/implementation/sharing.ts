import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import type * as Redacted from "effect/Redacted";
import { lookupAccess, type Access } from "../access";
import type { AuditEvent } from "../audit";
import { DriveRefusal, type DriveFailure } from "../contracts/drive";
import type {
  createItemsShare,
  createRequest,
  createShare,
} from "../contracts/sharing";
import type { DriveStore, DriveUser } from "../drive-store";
import type { FileActivity } from "../file-activity";
import { withMutation } from "../file-mutations";
import { LinkTargets } from "../link-targets";
import { authorize } from "./access";
import { Drive, existing, io, resolve } from "./drive";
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
  const drive = yield* Drive;
  const located = yield* drive.locate(requested);
  yield* authorize(access, located.relative, "admin");
  const target = yield* resolve(located.relative);
  return target.relative;
});

type LinkInput = Omit<typeof createShare.Type, "path">;

type Creation =
  | { kind: "link"; input: typeof createShare.Type }
  | { kind: "uploadLink"; input: typeof createRequest.Type };

const newLink = Effect.fn("Sharing.newLink")(function* (
  access: Access,
  input: { expiresAt: number | null },
  passwordHash: string | null,
) {
  const random = yield* SecureRandom.SecureRandom;
  return {
    id: yield* random.uuidV4(),
    token: Base64Url.encode(yield* random.randomBytes(32)),
    createdBy: access.user.id,
    createdAt: yield* Clock.currentTimeMillis,
    expiresAt: input.expiresAt,
    passwordHash,
  };
});

const publishLink = Effect.fn("Sharing.publishLink")(function* (
  drive: DriveStore,
  userId: string,
  targets: LinkTargets,
  input: LinkInput,
  passwordHash: string | null,
) {
  const epoch = yield* io("read access epoch", () => drive.accessEpoch());
  const access = yield* lookupAccess(drive, userId, Effect.succeed(epoch));
  for (const path of targets) {
    yield* authorize(access, path, "admin");
    yield* existing(path);
  }
  const { mode, maxDownloads, acknowledgeAllHomeFolders } = input;
  for (const path of targets)
    yield* share(drive, path, "link", acknowledgeAllHomeFolders, Effect.void);
  const link = yield* newLink(access, input, passwordHash);
  const created = yield* io("create public share", () =>
    drive.createShare(
      { ...link, targets, mode, maxDownloads, downloadCount: 0 },
      epoch,
    ),
  );
  if (!created)
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message:
        "Your access to these items changed while the link was being created, so no link was created. Try again.",
    });
  const host = yield* Sharing;
  for (const path of targets)
    yield* host.activity(access.user, path, {
      action: "link_created",
      mode,
      ...LinkTargets.others(targets),
    });
  yield* host.audit(access.user, {
    action: "share.created",
    target: { type: "share", id: link.id, label: LinkTargets.label(targets) },
    details: {
      passwordProtected: passwordHash !== null,
      expiresAt: link.expiresAt,
      ...(targets.length > 1 && { items: targets.length }),
    },
  });
  return { token: link.token };
});

const publish = Effect.fn("Sharing.publish")(function* (
  drive: DriveStore,
  userId: string,
  path: string,
  creation: Creation,
  passwordHash: string | null,
) {
  if (creation.kind === "link") {
    const targets = LinkTargets.fromStored([path]);
    if (!targets)
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message: "Choose an item to share.",
      });
    return yield* publishLink(
      drive,
      userId,
      targets,
      creation.input,
      passwordHash,
    );
  }
  const access = yield* lookupAccess(drive, userId);
  yield* authorize(access, path, "admin");
  const target = yield* existing(path);
  if (!target.stats.isDirectory())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a folder to receive files.",
    });
  const link = {
    ...(yield* newLink(access, creation.input, passwordHash)),
    path,
  };
  const host = yield* Sharing;
  const details = {
    passwordProtected: passwordHash !== null,
    expiresAt: link.expiresAt,
  };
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
    { sharing: [path] },
  );
});

export const createForItems = Effect.fn("Sharing.createForItems")(function* (
  drive: DriveStore,
  access: Access,
  input: typeof createItemsShare.Type,
) {
  const paths = yield* Effect.forEach(input.paths, (requested) =>
    manageablePath(access, requested),
  );
  const parsed = LinkTargets.parse(paths);
  if (parsed.kind === "invalid")
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: `Nimbus did not create the link: ${parsed.reason} Nothing was shared. Choose each item once and try again.`,
    });
  yield* requireFutureExpiry(input.expiresAt);
  const host = yield* Sharing;
  const hash = input.password ? yield* host.hash(input.password) : null;
  const userId = access.user.id;
  return yield* withMutation(
    [],
    { userId },
    publishLink(drive, userId, parsed.targets, input, hash),
    { sharing: parsed.targets },
  );
});
