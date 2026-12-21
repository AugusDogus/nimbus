import * as Effect from "effect/Effect";
import { lookupAccess, type Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { updateShare } from "../contracts/sharing";
import type { DriveStore, Share } from "../drive-store";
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

const withTrashed = Effect.fn("Shares.withTrashed")(function* (
  drive: Pick<DriveStore, "trashedLinkTargets">,
  links: readonly Share[],
) {
  const trashed = yield* io("read link items in trash", () =>
    drive.trashedLinkTargets(links.map((link) => link.id)),
  );
  return links.map((link) => ({
    link,
    trashed: trashed.get(link.id) ?? [],
  }));
});

export const list = Effect.fn("Shares.list")(function* (
  drive: Pick<DriveStore, "listShares" | "trashedLinkTargets">,
  access: Access,
) {
  const links = yield* io("list public shares", () =>
    drive.listShares(access.user.id),
  );
  return (yield* withTrashed(drive, links)).map(({ link, trashed }) => {
    const authority = LinkAuthority.of(access, link, trashed);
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
      others: rest.length - unreadable + trashed.length,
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
  return (yield* withTrashed(drive, links)).map(({ link, trashed }) =>
    LinkAuthority.of(access, link, trashed).kind === "all"
      ? { ...publicShare(link), creator: creator(link.createdBy) }
      : {
          kind: "partial" as const,
          ...settingsOf(link),
          others: LinkAuthority.size(link, trashed) - 1,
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
    "This link was turned off, or you do not manage sharing of every item it opens, including any in trash.",
  );

const whileHeld = Effect.fn("Shares.whileHeld")(function* <A, E, R>(
  drive: DriveStore,
  userId: string,
  id: string,
  held: LinkTargets,
  operation: (
    share: Share,
    access: Access,
    authority: LinkAuthority,
  ) => Effect.Effect<A, E, R>,
) {
  const share = yield* io("recheck public share", () => drive.shareById(id));
  if (!share) return yield* notManaged();
  if (!LinkTargets.same(share.targets, held))
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message:
        "This link's items moved while you changed the link. Nothing was changed. Refresh and try again.",
    });
  const access = yield* lookupAccess(drive, userId);
  const trashed = yield* io("read link items in trash", () =>
    drive.trashedLinkTargets([share.id]),
  );
  return yield* operation(
    share,
    access,
    LinkAuthority.of(access, share, trashed.get(share.id) ?? []),
  );
});

const withShare = Effect.fn("Shares.withShare")(function* <A, E, R>(
  drive: DriveStore,
  userId: string,
  id: string,
  operation: (
    share: Share,
    access: Access,
    authority: LinkAuthority,
  ) => Effect.Effect<A, E, R>,
) {
  const first = yield* io("look up public share", () => drive.shareById(id));
  if (!first) return yield* notManaged();
  return yield* withMutation(
    [],
    { userId },
    whileHeld(drive, userId, id, first.targets, operation),
    { within: first.targets },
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
    authority: LinkAuthority,
  ) {
    if (authority.kind !== "all")
      return yield* share.createdBy === access.user.id
        ? new DriveRefusal({
            code: "FORBIDDEN",
            message:
              "You no longer manage sharing of every item this link opens, including any in trash, so you cannot change it. The link is unchanged.",
          })
        : notManaged();
    const updated = yield* io("save public share", () =>
      drive.updateShare(share, {
        expiresAt: input.expiresAt,
        maxDownloads: input.maxDownloads,
        mode: input.mode,
        password,
      }),
    );
    if (!updated)
      return yield* unchanged(
        "This link was turned off or its items changed while you edited it, so its settings were not saved.",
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
) {
  const host = yield* Sharing;
  const revoked = yield* io("revoke public share", () =>
    drive.revokeShare(share),
  );
  if (!revoked)
    return yield* unchanged(
      "This link was already turned off, or its items changed while you turned it off.",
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
  const turnOff = Effect.fn("Shares.turnOff")(function* (
    share: Share,
    access: Access,
    authority: LinkAuthority,
  ) {
    if (authority.kind !== "all" && share.createdBy !== access.user.id)
      return yield* notManaged();
    yield* remove(drive, access, share);
  });
  yield* withShare(drive, userId, id, turnOff);
});

export const removeItems = Effect.fn("Shares.removeItems")(function* (
  drive: DriveStore,
  userId: string,
  id: string,
) {
  const host = yield* Sharing;
  const detach = Effect.fn("Shares.detach")(function* (
    share: Share,
    access: Access,
    authority: LinkAuthority,
  ) {
    const managed =
      authority.kind === "all" ? [...share.targets] : authority.managed;
    if (managed.length === 0)
      return yield* unchanged(
        "You do not manage sharing of any item this link opens.",
      );
    const outcome = yield* io("remove items from public share", () =>
      drive.detachShareTargets(share, managed),
    );
    if (!outcome)
      return yield* unchanged(
        "This link was turned off or its items changed while you changed it.",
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
      details: { items: managed.length, deleted: outcome === "deleted" },
    });
  });
  yield* withShare(drive, userId, id, detach);
});
