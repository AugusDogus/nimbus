import path from "node:path";
import { permissionFor, type Access } from "@nimbus/api/access";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { DriveStore, Permission, Subject } from "@nimbus/api/drive-store";
import { flushActivity, type FileActivity } from "@nimbus/api/file-activity";
import { lexicalPath, requireExisting } from "@nimbus/api/file-operations";
import type { Database } from "./db";
import { FileActivityStore, type StoredActivity } from "./file-activity-store";

/** The folders above `relative`, nearest first, the drive root last. */
function ancestorsOf(relative: string) {
  const folders: string[] = [];
  for (let at = relative; at !== "";) {
    at = path.posix.dirname(at);
    if (at === ".") at = "";
    folders.push(at);
  }
  return folders;
}

/** The item at `requested`, once the caller may read it; checked before it is looked up. */
async function readableItem(access: Access, requested: string) {
  const target = lexicalPath(requested);
  access.require(target.relative, "read");
  return requireExisting(target.relative);
}

const rank: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

/** Someone with access, as the Sharing section lists them. */
export type PersonWithAccess = {
  permission: Permission;
  via: string | null;
} & (
  | { kind: "user"; id: string; name: string; you: boolean }
  | { kind: "group"; id: string; name: string; members: number | null }
);

/**
 * Who can open the item and how, as someone who manages its sharing may see it today: direct
 * grants on it, and grants on each folder above it that they also manage, with the folder
 * they come from. Each person or group is listed once, at their strongest access.
 */
async function peopleWithAccess(
  store: DriveStore,
  access: Access,
  relative: string,
): Promise<PersonWithAccess[]> {
  const levels = [relative, ...ancestorsOf(relative)].filter((at) =>
    access.can(at, "admin"),
  );
  const strongest = new Map<
    string,
    { subject: Subject; permission: Permission; from: string }
  >();
  for (const at of levels)
    for (const grant of await store.grantsForPath(at)) {
      const key = `${grant.subject.type}:${grant.subject.id}`;
      const known = strongest.get(key);
      // Nearest first, so a tie keeps the nearest folder.
      if (!known || rank[grant.permission] > rank[known.permission])
        strongest.set(key, {
          subject: grant.subject,
          permission: grant.permission,
          from: at,
        });
    }
  const [users, groups] = await Promise.all([
    store.listUsers(),
    store.listGroups(),
  ]);
  return [...strongest.values()].flatMap(
    ({ subject, permission, from }): PersonWithAccess[] => {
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
          // Who belongs to a group is shown to server administrators only.
          members: access.isAdmin ? group.memberIds.length : null,
          permission,
          via,
        },
      ];
    },
  );
}

/** An event as its reader may see it. */
export type ActivityView =
  | {
      kind:
        | "uploaded"
        | "replaced"
        | "edited"
        | "trashed"
        | "restored"
        | "version_restored"
        /** Access or links changed; details are for those who manage sharing. */
        | "sharing_changed";
    }
  | { kind: "renamed"; from: string }
  /** Folder names only where the reader may open that folder. */
  | { kind: "moved"; from: string | null; to: string | null }
  | { kind: "copied"; from: string | null }
  | {
      kind: "access_added" | "access_removed";
      subject: string;
      permission: Permission;
    }
  /** `mode` is null where the history does not know it; see FileActivity. */
  | {
      kind: "link_created" | "link_updated" | "link_removed";
      mode: string | null;
    };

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
  switch (activity.action) {
    case "renamed":
      return { kind: "renamed", from: activity.from };
    case "moved":
      return {
        kind: "moved",
        from: folder(activity.from),
        to: folder(activity.to),
      };
    case "copied":
      return { kind: "copied", from: folder(activity.from) };
    case "access_added":
    case "access_removed": {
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
    case "link_created":
    case "link_updated":
    case "link_removed":
      return manages
        ? { kind: activity.action, mode: activity.mode }
        : { kind: "sharing_changed" };
    default:
      return { kind: activity.action };
  }
}

function actorOf(
  actor: StoredActivity["actor"],
  access: Access,
  user: (id: string) => string | null,
) {
  if (actor.type === "link") return { kind: "link" as const };
  if (actor.id === access.user.id) return { kind: "you" as const };
  // The account's name now, or as it was when the account is gone.
  return { kind: "person" as const, name: user(actor.id) ?? actor.label };
}

/**
 * The Sharing section: who can open the item and every public link to it, naming who made
 * others' links, for someone who manages its sharing, as the share dialog shows them; for anyone
 * else, only their own access.
 */
async function sharingOf(store: DriveStore, access: Access, relative: string) {
  if (!access.can(relative, "admin"))
    return {
      kind: "viewer" as const,
      permission: permissionFor(access, relative),
    };
  const [people, { links }, users] = await Promise.all([
    peopleWithAccess(store, access, relative),
    store.sharingAt([relative]),
    store.listUsers(),
  ]);
  const madeBy = (id: string) => {
    if (id === access.user.id) return null;
    const found = users.find((entry) => entry.id === id);
    // Links go with their creator's account, so one is always found.
    return found ? found.name.trim() || found.email : "Another account";
  };
  return {
    kind: "manager" as const,
    people,
    links: links.map((link) => ({
      id: link.id,
      token: link.token,
      mode: link.mode,
      expiresAt: link.expiresAt,
      passwordProtected: link.passwordHash !== null,
      downloadCount: link.downloadCount,
      maxDownloads: link.maxDownloads,
      /** Who made the link when someone else did, or null for the caller's own. */
      madeBy: madeBy(link.createdBy),
    })),
  };
}

/**
 * The Activity section: a page of the item's history, newest first, as the caller may see it.
 * Anyone who can open the item sees who did what and when; folder names only where they may
 * open that folder, and who was given access or links only if they manage its sharing.
 */
async function activityOf(
  database: Database,
  store: DriveStore,
  access: Access,
  relative: string,
  page: { before?: number; limit: number },
) {
  // Events queued a moment ago are part of the answer.
  await flushActivity();
  const stored = await FileActivityStore.list(database, relative, page);
  const manages = access.can(relative, "admin");
  const [users, groups] = await Promise.all([
    store.listUsers(),
    manages ? store.listGroups() : Promise.resolve([]),
  ]);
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
}

export const FilePanel = { readableItem, sharingOf, activityOf } as const;
