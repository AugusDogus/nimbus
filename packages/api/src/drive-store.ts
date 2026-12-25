import { z } from "zod";
import type { FileRequest, FileRequestStore } from "./file-request";
import type { FileVersionStore } from "./file-versions";
import type { LinkTargets } from "./link-targets";

export const permissionSchema = z.enum(["read", "write", "admin"]);
export type Permission = z.infer<typeof permissionSchema>;
export const subjectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), id: z.string().min(1) }),
  z.object({ type: z.literal("group"), id: z.string().min(1) }),
]);
export type Subject = z.infer<typeof subjectSchema>;
export type DriveUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
};
export type Grant = {
  id: string;
  subject: Subject;
  path: string;
  permission: Permission;
};
/** `view` links offer previews only; `download` links also offer downloads and ZIPs. */
export const shareModeSchema = z.enum(["download", "view"]);
export type ShareMode = z.infer<typeof shareModeSchema>;
export type Group = { id: string; name: string; memberIds: string[] };
export type Share = {
  id: string;
  token: string;
  /** The items the link opens; a link to one item has one. */
  targets: LinkTargets;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
  passwordHash: string | null;
  downloadCount: number;
  maxDownloads: number | null;
  mode: ShareMode;
};
/** Why a trash record is reattached: see `DriveStore.restoreTrash`. */
export type TrashReturn = "restore" | "undo";
/** What trashing an item did to one link that held it or items inside it. */
export type LinkRemoval = {
  /** "deleted" when the item held all the link had left. */
  kind: "detached" | "deleted";
  /** The link as it was before. */
  share: Share;
  /** Its stored targets at or under the trashed item, now removed, in path order. */
  removed: string[];
};
/**
 * A link read in one snapshot: with every target row it has stored, `members`, in path order,
 * nested ones too, which moves can leave inside another target, and the access epoch then.
 */
export type ShareSnapshot = {
  share: Share;
  members: readonly string[];
  accessEpoch: number;
};
/**
 * A link as it was checked: a write to it applies only while it still has exactly these members
 * and access is still at this epoch, so authority decided on the snapshot holds for the write.
 */
export type ShareRef = Pick<Share, "id" | "createdBy"> &
  Pick<ShareSnapshot, "members" | "accessEpoch">;
/** How a write to a link checked as `ShareRef` went: "changed" when it moved since. */
export type ShareWrite<A> =
  | { kind: "done"; value: A }
  | { kind: "gone" }
  | { kind: "changed" };
/** Which link a turn-off is for: as checked, or by id whatever it holds now. */
export type RevokedLink =
  | { kind: "checked"; link: ShareRef }
  | { kind: "any"; id: string };
/**
 * A link's new settings. Its password is kept as stored when saved, never copied from an
 * earlier read, so a concurrent change to it is not undone.
 */
export type ShareSettings = Pick<
  Share,
  "expiresAt" | "maxDownloads" | "mode"
> & {
  password: { kind: "keep" } | { kind: "replace"; hash: string | null };
};
export type TrashItem = {
  id: string;
  path: string;
  deletedBy: string;
  deletedAt: number;
  expiresAt: number;
};
export type Bookmark = {
  path: string;
  starred: boolean;
  accessedAt: number;
  /** How many times this user opened the item. */
  visits: number;
};
export type BookmarkChange =
  | { type: "open" }
  | { type: "star"; starred: boolean };
/** A WebDAV dead property: an arbitrary client-set XML element, keyed by expanded name. */
export type DavProperty = { namespace: string; name: string; xml: string };
export type DavPropertyName = Pick<DavProperty, "namespace" | "name">;
export type AppPassword = {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  createdAt: number;
};

/** An account's personal folder, kept at a fixed path for the account's lifetime. */
export type Home = { userId: string; path: string };
/** Live paths that carry each kind of sharing record; records detached into trash are not live. */
export type SharedPaths = {
  grants: string[];
  links: string[];
  fileRequests: string[];
  bookmarks: string[];
  /** Folders offered to paired devices in a library. */
  libraryFolders: string[];
};

/**
 * A change whose filesystem step and database step a crash could separate, recorded before its
 * filesystem step and removed with its last step. See `PendingChanges`.
 */
/** A change that touches both the filesystem and the database, as it records itself. */
export type PendingChangeRecord = {
  id: string;
  /** Which item moved, as `PendingChanges.identityAt` gives it: device, inode and birth time. */
  identity: string;
} & (
  | { kind: "trash" | "restore"; trashId: string }
  | { kind: "move"; from: string; to: string }
);

/**
 * A recorded change as stored: with the server process that recorded it, which the store
 * stamps (see ServerRun.processId), or null for one recorded before owners were kept.
 */
export type PendingChange = PendingChangeRecord & { owner: string | null };

/** Sharing records found at some paths, by kind. */
export type SharingRecords = {
  grants: Grant[];
  links: Share[];
  fileRequests: FileRequest[];
};

/** Persistence boundary. Filesystem content remains on disk, never in these records. */
export type DriveStore = {
  /**
   * A number that changes whenever any account, grant, group or membership changes, by
   * whatever writer. Access computed at one epoch stays valid until it changes.
   */
  accessEpoch(): Promise<number>;
  getUser(id: string): Promise<DriveUser | null>;
  listUsers(): Promise<DriveUser[]>;
  grantsForUser(userId: string): Promise<Grant[]>;
  grantsForPath(path: string): Promise<Grant[]>;
  saveGrant(grant: Grant): Promise<void>;
  removeGrant(id: string): Promise<void>;
  listGroups(): Promise<Group[]>;
  saveGroup(group: Group): Promise<void>;
  removeGroup(id: string): Promise<void>;
  /**
   * Record a link: true when recorded. With `accessEpoch`, the epoch its creator's right to share
   * was checked at, only while that is still the epoch, so a grant removed since cannot let the
   * link in; false, recording nothing, otherwise.
   */
  createShare(share: Share, accessEpoch?: number): Promise<boolean>;
  getShare(token: string): Promise<Share | null>;
  /** The live link with this id, whoever made it. */
  shareById(id: string): Promise<Share | null>;
  /** The live link with this id, its members and the access epoch, in one snapshot. */
  shareSnapshot(id: string): Promise<ShareSnapshot | null>;
  listShares(userId: string): Promise<Share[]>;
  /** Change a link's settings while it is as checked. */
  updateShare(
    link: ShareRef,
    settings: ShareSettings,
  ): Promise<ShareWrite<Share>>;
  /**
   * Remove `paths`, among its members, from a link while it is as checked, and delete the link
   * if that leaves it none, counted in the same transaction: "detached" or "deleted".
   */
  removeShareMembers(
    link: ShareRef,
    paths: readonly string[],
  ): Promise<ShareWrite<"detached" | "deleted">>;
  /** Delete a link and remember that it was turned off. */
  revokeShare(link: RevokedLink): Promise<ShareWrite<void>>;
  /** Whether `token` belonged to a link its owner revoked, within the records' retention. */
  wasShareRevoked(token: string): Promise<boolean>;
  /** Remove revoked-link records older than their retention at `now`. */
  pruneRevokedShares(now: number): Promise<void>;
  /** Atomically count one download unless the link has used its limit. */
  claimDownload(id: string): Promise<boolean>;
  /**
   * Give back one download `claimDownload` counted for a view that delivered nothing. Only
   * the claimant calls it, once, so the count never drops below the claims still held.
   */
  refundDownload(id: string): Promise<void>;
  homeOf(userId: string): Promise<string | null>;
  listHomes(): Promise<Home[]>;
  /** Whether a home folder is at or under a path. */
  hasHomeWithin(path: string): Promise<boolean>;
  /** Record a home and its owner's grant together. Fails if the account already has a home. */
  createHome(home: Home, grant: Grant): Promise<void>;
  /** Folders Nimbus created to hold home folders. */
  listHomeContainers(): Promise<string[]>;
  /** Record that Nimbus is creating `path` to hold home folders. */
  addHomeContainer(path: string): Promise<void>;
  /** Forget a home container record whose folder could not be created. */
  removeHomeContainer(path: string): Promise<void>;
  /** Every live path with a grant, public link, upload link, or bookmark, by kind. */
  sharedPaths(): Promise<SharedPaths>;
  /**
   * Live grants, public links and upload links recorded exactly at one of `paths`: a link is
   * included, with all its targets, when one of them is at one of `paths`.
   */
  sharingAt(paths: readonly string[]): Promise<SharingRecords>;
  /** Whether administrators allowed sharing the home-folder container and folders above it. */
  homeContainerSharingAllowed(): Promise<boolean>;
  /** Return the previous value, or "handover" if another server could still create shares. */
  setHomeContainerSharingAllowed(
    allowed: boolean,
    by: string,
  ): Promise<boolean | "handover">;
  /** Dead properties of each path. Paths without properties are absent from the map. */
  davProperties(paths: readonly string[]): Promise<Map<string, DavProperty[]>>;
  /** Set and remove dead properties of one path in a single transaction. */
  patchDavProperties(
    path: string,
    set: readonly DavProperty[],
    remove: readonly DavPropertyName[],
  ): Promise<void>;
  /** Replace the dead properties at or under `to` with copies of those at or under `from`. */
  copyDavProperties(from: string, to: string): Promise<void>;
  /**
   * Record a trashed item and, in the same transaction, detach the direct grants, bookmarks, and
   * dead properties at or under its path. Detached records stay with the trash record and never
   * match live paths, so content later created at that path cannot inherit them. Every link
   * target at or under its path is removed, and each link left with none deleted and remembered
   * as turned off: only undoing the trash returns them (`restoreTrash`). Each link changed, as it
   * was before.
   */
  addTrash(item: TrashItem): Promise<LinkRemoval[]>;
  getTrash(id: string): Promise<TrashItem | null>;
  /**
   * The grants detached with a trash item that apply to an account, directly or through a
   * group it belongs to now. Empty when the item is not in trash.
   */
  detachedGrantsFor(id: string, userId: string): Promise<Grant[]>;
  listTrash(userId: string | null): Promise<TrashItem[]>;
  /**
   * Delete a trash record and reattach its detached records at the item's original path.
   * "restore", the item coming back from trash, never returns it to a link: link records kept
   * with it, by earlier releases too, are discarded. "undo", for a trash that never moved the
   * item or was reversed within the same change, also returns what `addTrash` took from links.
   */
  restoreTrash(id: string, kind: TrashReturn): Promise<void>;
  /** Permanently delete a trash record together with its detached records. */
  removeTrash(id: string): Promise<void>;
  listBookmarks(userId: string): Promise<Bookmark[]>;
  saveBookmark(userId: string, bookmark: Bookmark): Promise<void>;
  /**
   * Record, in one statement, an open of `path` (one more visit, opened at
   * `at`) or a change of its star (which is not an open), creating the
   * bookmark if needed.
   */
  recordBookmark(
    userId: string,
    path: string,
    change: BookmarkChange,
    at: number,
  ): Promise<void>;
  listAppPasswords(userId: string): Promise<AppPassword[]>;
  addAppPassword(password: AppPassword): Promise<void>;
  findAppPassword(tokenHash: string): Promise<AppPassword | null>;
  removeAppPassword(id: string, userId: string): Promise<void>;
  /**
   * Rewrite links, direct grants, bookmarks, and dead properties at or under `from` to the same relative
   * location under `to`, after dropping records left at or under the vacant `to` by content
   * removed outside Nimbus. Grants on ancestors are never rewritten: moved content loses what
   * it inherited at its source and inherits from its destination instead.
   */
  movePath(
    from: string,
    to: string,
    /** A pending move to settle in the same transaction. */
    settles?: string,
  ): Promise<void>;
  addPendingChange(change: PendingChangeRecord): Promise<void>;
  /** The recorded change `id` as it stands now, or null once it was settled. */
  getPendingChange(id: string): Promise<PendingChange | null>;
  /**
   * Claim the undo of transfer receipt `receiptId` until `expiresAt`, unless it was claimed
   * already: true when this call claimed it. Claims are shared by every server process, so a
   * receipt is undone at most once even while an update runs two servers side by side.
   * Expired claims are forgotten.
   */
  claimUndo(
    receiptId: string,
    expiresAt: number,
    now?: number,
  ): Promise<boolean>;
  /** Give back a claim whose undo changed nothing, so the receipt can be tried again. */
  releaseUndo(receiptId: string): Promise<void>;
  removePendingChange(id: string): Promise<void>;
  listPendingChanges(): Promise<PendingChange[]>;
  /**
   * Delete the links, direct grants, file requests, bookmarks, dead properties and file history
   * at or under a path where nothing exists, in one transaction. Only content removed outside
   * Nimbus leaves records at a vacant path; Nimbus's own moves and trash take theirs along, and
   * a file moved over another ends its records here once its content has moved. Call it through
   * `VacantPath.claim`, which checks the path is vacant, unless the caller just emptied the path
   * itself. Payloads of dropped history are swept by version cleanup.
   */
  claimVacant(path: string): Promise<void>;
  /**
   * Whether `claimVacant` or `caseVariants` could find anything for `path`: any record at or
   * under it in any ASCII letter case, history at or under it exactly. One cheap check, since
   * most new paths have none.
   */
  hasRecordsNear(path: string): Promise<boolean>;
  /**
   * Other spellings of `path`, differing only in ASCII letter case, at which grants, links,
   * file requests, stars or dead properties exist, at or above records below them. History
   * under other spellings is left alone. On case-insensitive storage
   * these name the same item.
   */
  caseVariants(path: string): Promise<string[]>;
  fileRequests: FileRequestStore;
  versions: FileVersionStore;
};
