import type { Access } from "@nimbus/api/access";
import { DriveRoot } from "@nimbus/api/drive-root";
import type { DriveStore, Permission } from "@nimbus/api/drive-store";
import { flushActivity, type FileActivity } from "@nimbus/api/file-activity";
import { lexicalPath, requireExisting } from "@nimbus/api/file-operations";
import type { Database } from "./db";
import { FileActivityStore, type StoredActivity } from "./file-activity-store";

/** The item at `requested`, once the caller may read it; checked before it is looked up. */
async function readableItem(access: Access, requested: string) {
  const target = lexicalPath(requested);
  access.require(target.relative, "read");
  return requireExisting(target.relative);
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
  | { kind: "link_created" | "link_updated" | "link_removed"; mode: string };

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

export const FilePanel = { readableItem, activityOf } as const;
