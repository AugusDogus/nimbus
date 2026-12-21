import * as Effect from "effect/Effect";
import { lookupAccess, type Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { updateShare } from "../contracts/sharing";
import type {
  DriveStore,
  RevokedLink,
  Share,
  ShareRef,
  ShareSnapshot,
  ShareWrite,
} from "../drive-store";
import { withMutation } from "../file-mutations";
import { LinkAuthority } from "../link-authority";
import { LinkTargets } from "../link-targets";
import { io } from "./drive";
import { Sharing, manageablePath, requireFutureExpiry } from "./sharing";

const settingsOf = (share: Share) => ({
  id: share.id,
  createdBy: share.createdBy,
  createdAt: share.createdAt,
  expiresAt: share.expiresAt,
  downloadCount: share.downloadCount,
  maxDownloads: share.maxDownloads,
  mode: share.mode,
  passwordProtected: share.passwordHash !== null,
});

const publicShare = (share: Share) => {
  const targets: [string, ...string[]] = [
    share.targets[0],
    ...share.targets.slice(1),
  ];
  return {
    kind: "managed" as const,
    ...settingsOf(share),
    token: share.token,
    targets,
  };
};

export const list = Effect.fn("Shares.list")(function* (
  drive: Pick<DriveStore, "listShares">,
  access: Access,
) {
  const links = yield* io("list public shares", () =>
    drive.listShares(access.user.id),
  );
  return links.map((link) => {
    const authority = LinkAuthority.of(access, link.targets);
    if (authority.kind === "all") return publicShare(link);
    const rest = link.targets.filter(
      (target) => !authority.managed.includes(target),
    );
    const unreadable = rest.filter(
      (target) => !access.can(target, "read"),
    ).length;
    return {
      kind: "partial" as const,
      ...settingsOf(link),
      managed: authority.managed,
      others: rest.length - unreadable,
      unreadable,
    };
  });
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
  return links.map((link) =>
    LinkAuthority.of(access, link.targets).kind === "all"
      ? { ...publicShare(link), creator: creator(link.createdBy) }
      : {
          kind: "partial" as const,
          ...settingsOf(link),
          others: link.targets.length - 1,
          creator: creator(link.createdBy),
        },
  );
});

const unchanged = (message: string) =>
  new DriveRefusal({
    code: "NOT_FOUND",
    message: `${message} The link is unchanged.`,
  });

const notManaged = () =>
  unchanged(
    "This link was turned off, or you do not manage sharing of every item it opens.",
  );

const changed = () =>
  new DriveRefusal({
    code: "CONFLICT",
    message:
      "This link changed while you were changing it, so nothing was saved and the link is as it was. Try again.",
  });

type Checked = {
  snapshot: ShareSnapshot;
  ref: ShareRef;
  access: Access;
  authority: LinkAuthority;
};

const refOf = ({ share, members, accessEpoch }: ShareSnapshot): ShareRef => ({
  id: share.id,
  createdBy: share.createdBy,
  members,
  accessEpoch,
});

const outcome = <A>(
  write: ShareWrite<A>,
  gone: () => DriveRefusal,
): Effect.Effect<A, DriveRefusal> =>
  write.kind === "done"
    ? Effect.succeed(write.value)
    : Effect.fail(write.kind === "gone" ? gone() : changed());

const whileHeld = Effect.fn("Shares.whileHeld")(function* <A, E, R>(
  drive: DriveStore,
  userId: string,
  first: ShareSnapshot,
  operation: (checked: Checked) => Effect.Effect<A, E, R>,
) {
  const snapshot = yield* io("recheck public share", () =>
    drive.shareSnapshot(first.share.id),
  );
  if (!snapshot) return yield* notManaged();
  if (!LinkTargets.same(snapshot.members, first.members))
    return yield* changed();
  const access = yield* lookupAccess(
    drive,
    userId,
    Effect.succeed(snapshot.accessEpoch),
  );
  return yield* operation({
    snapshot,
    ref: refOf(snapshot),
    access,
    authority: LinkAuthority.of(access, snapshot.share.targets),
  });
});

const withShare = Effect.fn("Shares.withShare")(function* <A, E, R>(
  drive: DriveStore,
  userId: string,
  id: string,
  operation: (checked: Checked) => Effect.Effect<A, E, R>,
) {
  const first = yield* io("look up public share", () =>
    drive.shareSnapshot(id),
  );
  if (!first) return yield* notManaged();
  return yield* withMutation(
    [],
    { userId },
    whileHeld(drive, userId, first, operation),
    { within: first.share.targets },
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
  const edit = Effect.fn("Shares.edit")(function* ({
    snapshot: { share },
    ref,
    access,
    authority,
  }: Checked) {
    if (authority.kind !== "all")
      return yield* share.createdBy === access.user.id
        ? new DriveRefusal({
            code: "FORBIDDEN",
            message:
              "You no longer manage sharing of every item this link opens, so you cannot change it. The link is unchanged.",
          })
        : notManaged();
    const updated = yield* outcome(
      yield* io("save public share", () =>
        drive.updateShare(ref, {
          expiresAt: input.expiresAt,
          maxDownloads: input.maxDownloads,
          mode: input.mode,
          password,
        }),
      ),
      () =>
        unchanged(
          "This link was turned off while you edited it, so its settings were not saved.",
        ),
    );
    for (const target of updated.targets)
      yield* host.activity(access.user, target, {
        action: "link_updated",
        mode: updated.mode,
        ...LinkTargets.others(updated.targets),
      });
    yield* host.audit(access.user, {
      action: "share.updated",
      target: {
        type: "share",
        id: updated.id,
        label: LinkTargets.label(updated.targets),
      },
      details: {
        password: input.password.kind,
        expiresAt: updated.expiresAt,
        maxDownloads: updated.maxDownloads,
        mode: updated.mode,
      },
    });
    return publicShare(updated);
  });
  return yield* withShare(drive, userId, input.id, edit);
});

export const remove = Effect.fn("Shares.remove")(function* (
  drive: Pick<DriveStore, "revokeShare">,
  access: Access,
  share: Share,
  which: RevokedLink,
) {
  const host = yield* Sharing;
  yield* outcome(
    yield* io("revoke public share", () => drive.revokeShare(which)),
    () => unchanged("This link was already turned off."),
  );
  for (const target of share.targets)
    yield* host.activity(access.user, target, {
      action: "link_removed",
      mode: share.mode,
      ...LinkTargets.others(share.targets),
    });
  yield* host.audit(access.user, {
    action: "share.revoked",
    target: {
      type: "share",
      id: share.id,
      label: LinkTargets.label(share.targets),
    },
  });
});

export const revoke = Effect.fn("Shares.revoke")(function* (
  drive: DriveStore,
  userId: string,
  id: string,
) {
  const turnOff = Effect.fn("Shares.turnOff")(function* ({
    snapshot: { share },
    ref,
    access,
    authority,
  }: Checked) {
    if (share.createdBy === access.user.id)
      return yield* remove(drive, access, share, { kind: "any", id: share.id });
    if (authority.kind !== "all") return yield* notManaged();
    yield* remove(drive, access, share, { kind: "checked", link: ref });
  });
  yield* withShare(drive, userId, id, turnOff);
});

export const removeItems = Effect.fn("Shares.removeItems")(function* (
  drive: DriveStore,
  userId: string,
  id: string,
) {
  const host = yield* Sharing;
  const detach = Effect.fn("Shares.detach")(function* ({
    snapshot: { share },
    ref,
    access,
    authority,
  }: Checked) {
    const managed =
      authority.kind === "all" ? [...share.targets] : authority.managed;
    if (managed.length === 0)
      return yield* unchanged(
        "You do not manage sharing of any item this link opens.",
      );
    const result = yield* outcome(
      yield* io("remove items from public share", () =>
        drive.removeShareMembers(ref, managed),
      ),
      () => unchanged("This link was turned off while you changed it."),
    );
    for (const target of managed)
      yield* host.activity(access.user, target, {
        action: "link_item_removed",
        mode: share.mode,
      });
    yield* host.audit(access.user, {
      action: "share.items_removed",
      target: {
        type: "share",
        id: share.id,
        label: LinkTargets.label(share.targets),
      },
      details: { items: managed.length, deleted: result === "deleted" },
    });
  });
  yield* withShare(drive, userId, id, detach);
});
