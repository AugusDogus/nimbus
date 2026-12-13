import * as Effect from "effect/Effect";
import { lookupAccess, type Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { updateShare } from "../contracts/sharing";
import type { DriveStore, Share } from "../drive-store";
import { withMutation } from "../file-mutations";
import { authorize } from "./access";
import { io } from "./drive";
import { Sharing, manageablePath, requireFutureExpiry } from "./sharing";

const publicShare = ({ passwordHash, ...share }: Share) => ({
  ...share,
  passwordProtected: passwordHash !== null,
});

export const list = Effect.fn("Shares.list")(function* (
  drive: Pick<DriveStore, "listShares">,
  userId: string,
) {
  const links = yield* io("list public shares", () => drive.listShares(userId));
  return links.map(publicShare);
});

export const forItem = Effect.fn("Shares.forItem")(function* (
  drive: DriveStore,
  access: Access,
  path: string,
) {
  const relative = yield* manageablePath(access, path);
  const [{ links }, users] = yield* Effect.all(
    [
      io("read sharing records", () => drive.sharingAt([relative])),
      io("list link creators", () => drive.listUsers()),
    ],
    { concurrency: 2 },
  );
  const creator = (id: string) => {
    if (id === access.user.id) return { kind: "you" } as const;
    const found = users.find((entry) => entry.id === id);
    return {
      kind: "person",
      name: found ? found.name.trim() || found.email : "Another account",
    } as const;
  };
  return links.map((link) => ({
    ...publicShare(link),
    creator: creator(link.createdBy),
  }));
});

const whileHeld = Effect.fn("Shares.whileHeld")(function* <A, E, R>(
  drive: DriveStore,
  userId: string,
  id: string,
  held: string,
  operation: (share: Share, access: Access) => Effect.Effect<A, E, R>,
) {
  const share = yield* io("recheck public share", () => drive.shareById(id));
  if (!share) return null;
  if (share.path !== held)
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message:
        "This link's item moved while you changed the link. Nothing was changed. Refresh and try again.",
    });
  const access = yield* lookupAccess(drive, userId);
  if (share.createdBy !== access.user.id && !access.can(share.path, "admin"))
    return null;
  return yield* operation(share, access);
});

const withManageableShare = Effect.fn("Shares.withManageableShare")(function* <
  A,
  E,
  R,
>(
  drive: DriveStore,
  userId: string,
  id: string,
  operation: (share: Share, access: Access) => Effect.Effect<A, E, R>,
) {
  const first = yield* io("look up public share", () => drive.shareById(id));
  if (!first) return null;
  return yield* withMutation(
    [],
    { userId },
    whileHeld(drive, userId, id, first.path, operation),
    { within: [first.path] },
  );
});

export const update = Effect.fn("Shares.update")(function* (
  drive: DriveStore,
  userId: string,
  input: typeof updateShare.Type,
) {
  yield* requireFutureExpiry(input.expiresAt);
  const host = yield* Sharing;
  const password =
    input.password.kind === "keep"
      ? input.password
      : {
          kind: "replace" as const,
          hash:
            input.password.kind === "set"
              ? yield* host.hash(input.password.value)
              : null,
        };
  const edit = Effect.fn("Shares.edit")(function* (
    share: Share,
    access: Access,
  ) {
    yield* authorize(access, share.path, "admin");
    const updated = yield* io("save public share", () =>
      drive.updateShare(share, {
        expiresAt: input.expiresAt,
        maxDownloads: input.maxDownloads,
        mode: input.mode,
        password,
      }),
    );
    if (!updated)
      return yield* new DriveRefusal({
        code: "NOT_FOUND",
        message:
          "This link was revoked while you edited it. Its settings were not saved.",
      });
    yield* host.activity(access.user, updated.path, {
      action: "link_updated",
      mode: updated.mode,
    });
    yield* host.audit(access.user, {
      action: "share.updated",
      target: { type: "share", id: updated.id, label: updated.path },
      details: {
        password: input.password.kind,
        expiresAt: updated.expiresAt,
        maxDownloads: updated.maxDownloads,
        mode: updated.mode,
      },
    });
    return publicShare(updated);
  });
  const result = yield* withManageableShare(drive, userId, input.id, edit);
  if (!result)
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message:
        "This link was revoked, or you do not manage sharing of its item. Its settings were not changed. Refresh the list.",
    });
  return result;
});

export const remove = Effect.fn("Shares.remove")(function* (
  drive: DriveStore,
  access: Access,
  share: Share,
) {
  const host = yield* Sharing;
  yield* io("revoke public share", () => drive.revokeShare(share));
  yield* host.activity(access.user, share.path, {
    action: "link_removed",
    mode: share.mode,
  });
  yield* host.audit(access.user, {
    action: "share.revoked",
    target: { type: "share", id: share.id, label: share.path },
  });
});

export const revoke = Effect.fn("Shares.revoke")(function* (
  drive: DriveStore,
  userId: string,
  id: string,
) {
  yield* withManageableShare(drive, userId, id, (share, access) =>
    remove(drive, access, share),
  );
});
