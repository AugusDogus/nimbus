import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { permissionFor, type Access } from "@nimbus/api/access";
import { DriveRoot } from "@nimbus/api/drive-root";
import { LinkAuthority } from "@nimbus/api/link-authority";
import type {
  Bookmark,
  DriveUser,
  Group,
  Grant,
  Permission,
  SharingRecords,
  Subject,
} from "@nimbus/api/drive-store";
import {
  flushActivityEffect,
  type FileActivity,
} from "@nimbus/api/file-activity";
import {
  Drive,
  authorize,
  existing,
  readableFile,
  type DriveFailure,
} from "@nimbus/api/drive-runtime";
import type { ActivityView, PersonWithAccess } from "../contracts/details";
import type { StoredActivity } from "../file-activity-store";

type Read<A> = Effect.Effect<A, DriveFailure>;
export class Panel extends Context.Service<
  Panel,
  {
    readonly users: Read<DriveUser[]>;
    readonly groups: Read<Group[]>;
    readonly grants: (path: string) => Read<Grant[]>;
    readonly sharing: (path: string) => Read<SharingRecords>;
    readonly trashedLinkTargets: (
      ids: readonly string[],
    ) => Read<Map<string, string[]>>;
    readonly bookmarks: (id: string) => Read<Bookmark[]>;
    readonly versions: (path: string) => Read<number>;
  }
>()("@nimbus/web/server/implementation/file-panel/Panel") {}

export const info = Effect.fn("FilePanel.info")(function* (
  access: Access,
  path: string,
) {
  const target = yield* readableFile(access, path);
  const panel = yield* Panel;
  const [bookmarks, versions] = yield* Effect.all(
    [panel.bookmarks(access.user.id), panel.versions(target.relative)],
    { concurrency: "unbounded" },
  );
  return {
    modified: target.stats.mtimeMs,
    created: target.stats.birthtimeMs > 0 ? target.stats.birthtimeMs : null,
    size: target.stats.size,
    starred: bookmarks.some(
      (bookmark) => bookmark.path === target.relative && bookmark.starred,
    ),
    versions,
    permission: permissionFor(access, target.relative),
  };
});

function ancestorsOf(relative: string) {
  const folders: string[] = [];
  for (let at = relative; at !== "";) {
    at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
    folders.push(at);
  }
  return folders;
}

export const readableItem = Effect.fn("FilePanel.readableItem")(function* (
  access: Pick<Access, "can">,
  requested: string,
) {
  const drive = yield* Drive;
  const target = yield* drive.locate(requested);
  yield* authorize(access, target.relative, "read");
  return yield* existing(target.relative);
});

const rank: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

const grantsOf = Effect.fn("FilePanel.grantsOf")(function* (
  access: Access,
  relative: string,
) {
  const panel = yield* Panel;
  const levels = [relative, ...ancestorsOf(relative)].filter((at) =>
    access.can(at, "admin"),
  );
  const strongest = new Map<
    string,
    { subject: Subject; permission: Permission; from: string }
  >();
  for (const at of levels)
    for (const grant of yield* panel.grants(at)) {
      const key = `${grant.subject.type}:${grant.subject.id}`;
      const known = strongest.get(key);
      if (!known || rank[grant.permission] > rank[known.permission])
        strongest.set(key, {
          subject: grant.subject,
          permission: grant.permission,
          from: at,
        });
    }
  return [...strongest.values()];
});

function peopleWithAccess(
  access: Access,
  relative: string,
  grants: Effect.Success<ReturnType<typeof grantsOf>>,
  users: DriveUser[],
  groups: Group[],
) {
  return grants.flatMap(({ subject, permission, from }): PersonWithAccess[] => {
    const via = from === relative ? null : DriveRoot.nameOf(from);
    if (subject.type === "user") {
      const user = users.find((entry) => entry.id === subject.id);
      if (!user || user.banned) return [];
      return [
        {
          kind: "user",
          id: user.id,
          name: user.name.trim() || user.email,
          you: user.id === access.user.id,
          permission,
          via,
        },
      ];
    }
    const group = groups.find((entry) => entry.id === subject.id);
    if (!group) return [];
    return [
      {
        kind: "group",
        id: group.id,
        name: group.name,
        members: access.isAdmin ? group.memberIds.length : null,
        permission,
        via,
      },
    ];
  });
}

function viewOf(
  activity: FileActivity,
  access: Access,
  manages: boolean,
  names: {
    user: (id: string) => string | null;
    group: (id: string) => string | null;
  },
): ActivityView {
  const folder = (at: string) =>
    access.can(at, "read") ? DriveRoot.nameOf(at) : null;
  if (activity.action === "renamed")
    return { kind: "renamed", from: activity.from };
  if (activity.action === "moved")
    return {
      kind: "moved",
      from: folder(activity.from),
      to: folder(activity.to),
    };
  if (activity.action === "copied")
    return { kind: "copied", from: folder(activity.from) };
  if (
    activity.action === "access_added" ||
    activity.action === "access_removed"
  ) {
    const name =
      activity.subject.type === "user"
        ? names.user(activity.subject.id)
        : names.group(activity.subject.id);
    return manages && name !== null
      ? {
          kind: activity.action,
          subject: name,
          permission: activity.permission,
        }
      : { kind: "sharing_changed" };
  }
  if (
    activity.action === "link_created" ||
    activity.action === "link_updated" ||
    activity.action === "link_removed"
  )
    return manages
      ? {
          kind: activity.action,
          mode: activity.mode,
          others: activity.others ?? 0,
        }
      : { kind: "sharing_changed" };
  if (activity.action === "link_item_removed")
    return manages
      ? { kind: activity.action, mode: activity.mode }
      : { kind: "sharing_changed" };
  return { kind: activity.action };
}

function actorOf(
  actor: StoredActivity["actor"],
  access: Access,
  user: (id: string) => string | null,
) {
  if (actor.type === "link") return { kind: "link" as const };
  if (actor.id === access.user.id) return { kind: "you" as const };
  return { kind: "person" as const, name: user(actor.id) ?? actor.label };
}

export const sharingOf = Effect.fn("FilePanel.sharingOf")(function* (
  access: Access,
  relative: string,
) {
  if (!access.can(relative, "admin"))
    return {
      kind: "viewer" as const,
      permission: permissionFor(access, relative),
    };
  const panel = yield* Panel;
  const [grants, { links }, users, groups] = yield* Effect.all(
    [
      grantsOf(access, relative),
      panel.sharing(relative),
      panel.users,
      panel.groups,
    ],
    { concurrency: "unbounded" },
  );
  const people = peopleWithAccess(access, relative, grants, users, groups);
  const trashed = yield* panel.trashedLinkTargets(links.map((link) => link.id));
  const madeBy = (id: string) => {
    if (id === access.user.id) return null;
    const found = users.find((entry) => entry.id === id);
    return found ? found.name.trim() || found.email : "Another account";
  };
  return {
    kind: "manager" as const,
    people,
    links: links.map((link) => {
      const inTrash = trashed.get(link.id) ?? [];
      const facts = {
        id: link.id,
        mode: link.mode,
        expiresAt: link.expiresAt,
        passwordProtected: link.passwordHash !== null,
        downloadCount: link.downloadCount,
        maxDownloads: link.maxDownloads,
        madeBy: madeBy(link.createdBy),
        others: LinkAuthority.size(link, inTrash) - 1,
      };
      return LinkAuthority.of(access, link, inTrash).kind === "all"
        ? { kind: "managed" as const, ...facts, token: link.token }
        : { kind: "partial" as const, ...facts };
    }),
  };
});

export const activityOf = Effect.fn("FilePanel.activityOf")(function* (
  access: Access,
  relative: string,
  page: Read<{ events: StoredActivity[]; more: boolean }>,
) {
  yield* flushActivityEffect;
  const stored = yield* page;
  const manages = access.can(relative, "admin");
  const panel = yield* Panel;
  const [users, groups] = yield* Effect.all(
    [panel.users, manages ? panel.groups : Effect.succeed([])],
    { concurrency: "unbounded" },
  );
  const user = (id: string) => {
    const found = users.find((entry) => entry.id === id);
    return found ? found.name.trim() || found.email : null;
  };
  const group = (id: string) =>
    groups.find((entry) => entry.id === id)?.name ?? null;
  return {
    events: stored.events.map((event) => ({
      id: event.id,
      at: event.at,
      actor: actorOf(event.actor, access, user),
      event: viewOf(event.activity, access, manages, { user, group }),
    })),
    next: stored.more ? (stored.events.at(-1)?.id ?? null) : null,
  };
});
