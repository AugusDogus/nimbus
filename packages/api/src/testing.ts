import type {
  AppPassword,
  Bookmark,
  DavProperty,
  DriveStore,
  DriveUser,
  Grant,
  Group,
  Home,
  LinkRemoval,
  PendingChange,
  Share,
  ShareRef,
  ShareWrite,
  TrashItem,
} from "./drive-store";
import { isWithinPath } from "./safe-path";
import { LinkTargets } from "./link-targets";

export { linkTargets } from "./link-targets-testing";
import { ServerRun } from "./server-run";
import { createTestFileRequestStore } from "./file-request-testing";
import { createTestFileVersionStore } from "./file-versions-testing";
import { FileVersions } from "./file-versions";
import { crawl, reconcile } from "./search-crawler";
import { createSearchIndex, type SearchIndex } from "./search-index";
import type { SearchService } from "./search-service";
import { ContentIndex, type ContentIndexReader } from "./content-index";
import { ContentSearch, type ContentSearchService } from "./content-search";
import type { ContentVectorsReader } from "./content-vectors";
import type { TransferOutcome } from "./routers";

/** A link as kept: moves can leave one target inside another. */
type StoredShare = Omit<Share, "targets"> & { targets: string[] };

/** `share` as it opens: its outermost targets. */
function live(share: StoredShare): Share | null {
  const targets = LinkTargets.fromStored(share.targets);
  return targets ? { ...share, targets } : null;
}

export function createTestDriveStore() {
  const users = new Map<string, DriveUser>([
    [
      "user-1",
      {
        id: "user-1",
        name: "Owner",
        email: "owner@example.test",
        role: "admin",
        banned: false,
      },
    ],
    [
      "reader",
      {
        id: "reader",
        name: "Reader",
        email: "reader@example.test",
        role: "user",
        banned: false,
      },
    ],
  ]);
  const grants = new Map<string, Grant>();
  const groups = new Map<string, Group>();
  const shares = new Map<string, StoredShare>();
  const liveShares = () =>
    [...shares.values()].flatMap((share) => live(share) ?? []);
  /** Rewrite every target at or under `from` to the same place under `to`. */
  const relocateTargets = (from: string, to: string) => {
    for (const share of shares.values())
      share.targets = share.targets.map((target) =>
        isWithinPath(from, target) ? to + target.slice(from.length) : target,
      );
  };
  /** Drop every target at or under `path`, and the links left with none. */
  const dropTargets = (path: string) => {
    for (const [token, share] of shares) {
      share.targets = share.targets.filter(
        (target) => !isWithinPath(path, target),
      );
      if (share.targets.length === 0) shares.delete(token);
    }
  };
  const revokedShares = new Set<string>();
  // Tests edit the maps directly, so cached access is never reused.
  let epoch = 0;
  type Held =
    | { kind: "held"; token: string; stored: StoredShare }
    | Exclude<ShareWrite<never>, { kind: "done" }>;
  /** The stored link `id`, whatever it holds. */
  const held = (id: string): Held => {
    for (const [token, stored] of shares)
      if (stored.id === id) return { kind: "held", token, stored };
    return { kind: "gone" };
  };
  /** The link `link` names while it is as checked, as `DriveStore.updateShare` asks. */
  const holds = (link: ShareRef): Held => {
    const found = held(link.id);
    if (found.kind !== "held" || found.stored.createdBy !== link.createdBy)
      return { kind: "gone" };
    const members = [...found.stored.targets].sort();
    return link.accessEpoch === epoch &&
      members.length === link.members.length &&
      members.every((path, index) => path === link.members[index])
      ? found
      : { kind: "changed" };
  };
  const trash = new Map<string, TrashItem>();
  const properties = new Map<string, DavProperty[]>();
  const homes = new Map<string, Home>();
  const homeContainers = new Set<string>();
  const settings = { allowHomeContainerSharing: false };
  const fileRequests = createTestFileRequestStore();
  type Detached = {
    grants: Grant[];
    bookmarks: [string, Bookmark][];
    properties: [string, DavProperty[]][];
    /** Each link as it was before the trash, to undo one that never moved its item. */
    links: [string, StoredShare][];
  };
  const detached = new Map<string, Detached>();
  const bookmarks = new Map<string, Bookmark[]>();
  const passwords = new Map<string, AppPassword>();
  const pending = new Map<string, PendingChange>();
  /** Undone receipts by id, with when each claim lapses. */
  const undone = new Map<string, number>();
  const versions = createTestFileVersionStore();
  const store: DriveStore = {
    async accessEpoch() {
      return ++epoch;
    },
    async getUser(id) {
      return users.get(id) ?? null;
    },
    async listUsers() {
      return [...users.values()];
    },
    async grantsForUser(id) {
      return [...grants.values()].filter((grant) =>
        grant.subject.type === "user"
          ? grant.subject.id === id
          : groups.get(grant.subject.id)?.memberIds.includes(id),
      );
    },
    async grantsForPath(path) {
      return [...grants.values()].filter((grant) => grant.path === path);
    },
    async saveGrant(grant) {
      grants.set(grant.id, grant);
    },
    async removeGrant(id) {
      grants.delete(id);
    },
    async listGroups() {
      return [...groups.values()];
    },
    async saveGroup(group) {
      groups.set(group.id, group);
    },
    async removeGroup(id) {
      groups.delete(id);
      for (const [key, grant] of grants)
        if (grant.subject.type === "group" && grant.subject.id === id)
          grants.delete(key);
    },
    // The epoch changes on every read here, so a creation never waits on it.
    async createShare(share) {
      shares.set(share.token, { ...share, targets: [...share.targets] });
      return true;
    },
    async getShare(token) {
      const share = shares.get(token);
      return share ? live(share) : null;
    },
    async shareById(id) {
      return liveShares().find((share) => share.id === id) ?? null;
    },
    async listShares(userId) {
      return liveShares().filter((share) => share.createdBy === userId);
    },
    async shareSnapshot(id) {
      for (const stored of shares.values()) {
        const share = stored.id === id ? live(stored) : null;
        if (share)
          return {
            share,
            members: [...stored.targets].sort(),
            accessEpoch: ++epoch,
          };
      }
      return null;
    },
    async removeShareMembers(link, paths) {
      const found = holds(link);
      if (found.kind !== "held") return found;
      const { token, stored } = found;
      const kept = stored.targets.filter((target) => !paths.includes(target));
      if (kept.length === stored.targets.length) return { kind: "changed" };
      if (kept.length === 0) {
        shares.delete(token);
        return { kind: "done", value: "deleted" };
      }
      stored.targets = kept;
      return { kind: "done", value: "detached" };
    },
    async revokeShare(which) {
      const found =
        which.kind === "checked" ? holds(which.link) : held(which.id);
      if (found.kind !== "held") return found;
      shares.delete(found.token);
      revokedShares.add(found.token);
      return { kind: "done", value: undefined };
    },
    async wasShareRevoked(token) {
      return revokedShares.has(token);
    },
    async pruneRevokedShares() {},
    async updateShare(link, { password, ...settings }) {
      const found = holds(link);
      if (found.kind !== "held") return found;
      const updated = {
        ...found.stored,
        ...settings,
        ...(password.kind === "replace" && { passwordHash: password.hash }),
      };
      shares.set(found.token, updated);
      const share = live(updated);
      return share ? { kind: "done", value: share } : { kind: "gone" };
    },
    async claimDownload(id) {
      for (const share of shares.values())
        if (
          share.id === id &&
          (share.maxDownloads === null ||
            share.downloadCount < share.maxDownloads)
        ) {
          share.downloadCount++;
          return true;
        }
      return false;
    },
    async refundDownload(id) {
      for (const share of shares.values())
        if (share.id === id && share.downloadCount > 0) share.downloadCount--;
    },
    async addTrash(item) {
      trash.set(item.id, item);
      const removals: LinkRemoval[] = [];
      const links: [string, StoredShare][] = [];
      for (const [token, share] of shares) {
        const removed = share.targets
          .filter((target) => isWithinPath(item.path, target))
          .sort();
        const before = live(share);
        if (removed.length === 0 || !before) continue;
        links.push([token, { ...share, targets: [...share.targets] }]);
        share.targets = share.targets.filter(
          (target) => !removed.includes(target),
        );
        const kind = share.targets.length === 0 ? "deleted" : "detached";
        if (kind === "deleted") {
          shares.delete(token);
          revokedShares.add(token);
        }
        removals.push({ kind, share: before, removed });
      }
      detached.set(item.id, { ...take(item.path), links });
      versions.relocate(item.path, FileVersions.trashLocation(item.id));
      return removals;
    },
    async getTrash(id) {
      return trash.get(id) ?? null;
    },
    async detachedGrantsFor(id, userId) {
      return (detached.get(id)?.grants ?? []).filter((grant) =>
        grant.subject.type === "user"
          ? grant.subject.id === userId
          : groups.get(grant.subject.id)?.memberIds.includes(userId),
      );
    },
    async listTrash(userId) {
      return [...trash.values()].filter(
        (item) => userId === null || item.deletedBy === userId,
      );
    },
    async restoreTrash(id, kind) {
      const item = trash.get(id);
      const records = detached.get(id);
      trash.delete(id);
      detached.delete(id);
      if (!item || !records) return;
      take(item.path);
      dropTargets(item.path);
      versions.relocate(FileVersions.trashLocation(item.id), item.path);
      for (const grant of records.grants) grants.set(grant.id, grant);
      for (const [userId, bookmark] of records.bookmarks)
        bookmarks.set(userId, [...(bookmarks.get(userId) ?? []), bookmark]);
      for (const [path, entries] of records.properties)
        properties.set(path, entries);
      if (kind === "undo")
        for (const [token, link] of records.links) {
          const current = shares.get(token);
          if (current)
            current.targets = [
              ...new Set([...current.targets, ...link.targets]),
            ];
          else shares.set(token, link);
          revokedShares.delete(token);
        }
    },
    async homeOf(userId) {
      return homes.get(userId)?.path ?? null;
    },
    async listHomes() {
      return [...homes.values()];
    },
    async hasHomeWithin(path) {
      return [...homes.values()].some((home) => isWithinPath(path, home.path));
    },
    async createHome(home, grant) {
      if (
        homes.has(home.userId) ||
        [...homes.values()].some((other) => other.path === home.path)
      )
        throw new Error(
          `A home already exists for ${home.userId} or at ${home.path}.`,
        );
      homes.set(home.userId, home);
      grants.set(grant.id, grant);
    },
    async listHomeContainers() {
      return [...homeContainers];
    },
    async addHomeContainer(path) {
      if (homeContainers.has(path))
        throw new Error(`A home container is already recorded at ${path}.`);
      homeContainers.add(path);
    },
    async removeHomeContainer(path) {
      homeContainers.delete(path);
    },
    async sharingAt(paths) {
      const at = new Set(paths);
      const requests = (
        await Promise.all(
          [...users.keys()].map((userId) => fileRequests.list(userId)),
        )
      ).flat();
      return {
        grants: [...grants.values()].filter((grant) => at.has(grant.path)),
        links: liveShares().filter((share) =>
          share.targets.some((path) => at.has(path)),
        ),
        fileRequests: (
          await Promise.all(
            requests
              .filter((request) => at.has(request.path))
              .map((request) => fileRequests.getById(request.id)),
          )
        ).filter((request) => request !== null),
      };
    },
    async homeContainerSharingAllowed() {
      return settings.allowHomeContainerSharing;
    },
    async setHomeContainerSharingAllowed(allowed) {
      const previous = settings.allowHomeContainerSharing;
      settings.allowHomeContainerSharing = allowed;
      return previous;
    },
    async sharedPaths() {
      const requests = (
        await Promise.all(
          [...users.keys()].map((userId) => fileRequests.list(userId)),
        )
      ).flat();
      return {
        grants: [...grants.values()].map((grant) => grant.path),
        links: [...new Set(liveShares().flatMap((share) => share.targets))],
        fileRequests: requests.map((request) => request.path),
        bookmarks: [...bookmarks.values()]
          .flat()
          .map((bookmark) => bookmark.path),
        libraryFolders: [],
      };
    },
    async davProperties(paths) {
      return new Map(
        paths.flatMap((path) => {
          const entries = properties.get(path);
          return entries?.length ? [[path, entries] as const] : [];
        }),
      );
    },
    async patchDavProperties(path, set, remove) {
      const kept = (properties.get(path) ?? []).filter(
        (entry) =>
          ![...set, ...remove].some(
            (other) =>
              other.namespace === entry.namespace && other.name === entry.name,
          ),
      );
      properties.set(path, [...kept, ...set]);
    },
    async copyDavProperties(from, to) {
      for (const path of properties.keys())
        if (isWithinPath(to, path)) properties.delete(path);
      for (const [path, entries] of [...properties])
        if (isWithinPath(from, path))
          properties.set(to + path.slice(from.length), [...entries]);
    },
    async removeTrash(id) {
      trash.delete(id);
      detached.delete(id);
    },
    async listBookmarks(userId) {
      return bookmarks.get(userId) ?? [];
    },
    async saveBookmark(userId, bookmark) {
      bookmarks.set(userId, [
        ...(bookmarks.get(userId) ?? []).filter(
          (entry) => entry.path !== bookmark.path,
        ),
        bookmark,
      ]);
    },
    async recordBookmark(userId, path, change, at) {
      const list = bookmarks.get(userId) ?? [];
      const existing = list.find((entry) => entry.path === path);
      const opened = change.type === "open";
      const next: Bookmark = existing
        ? opened
          ? { ...existing, accessedAt: at, visits: existing.visits + 1 }
          : { ...existing, starred: change.starred }
        : {
            path,
            starred: opened ? false : change.starred,
            accessedAt: at,
            visits: opened ? 1 : 0,
          };
      bookmarks.set(userId, [
        ...list.filter((entry) => entry.path !== path),
        next,
      ]);
    },
    async listAppPasswords(userId) {
      return [...passwords.values()].filter(
        (password) => password.userId === userId,
      );
    },
    async addAppPassword(password) {
      passwords.set(password.id, password);
    },
    async findAppPassword(hash) {
      return (
        [...passwords.values()].find(
          (password) => password.tokenHash === hash,
        ) ?? null
      );
    },
    async removeAppPassword(id, userId) {
      if (passwords.get(id)?.userId === userId) passwords.delete(id);
    },
    fileRequests,
    versions,
    async hasRecordsNear() {
      // Always worth a full claim here: the maps are small, and the claim checks every kind.
      return true;
    },
    async caseVariants(path) {
      const variants = new Set<string>();
      const lower = path.toLowerCase();
      for (const recorded of [
        ...[...grants.values()].map((grant) => grant.path),
        ...[...shares.values()].flatMap((share) => share.targets),
        ...[...bookmarks.values()].flat().map((bookmark) => bookmark.path),
        ...properties.keys(),
      ]) {
        const prefix = recorded.slice(0, path.length);
        if (
          prefix !== path &&
          prefix.toLowerCase() === lower &&
          (recorded.length === path.length || recorded[path.length] === "/")
        )
          variants.add(prefix);
      }
      return [...variants];
    },
    async claimVacant(path) {
      take(path);
      dropTargets(path);
      await versions.removeAt(path);
    },
    async addPendingChange(change) {
      pending.set(change.id, { ...change, owner: ServerRun.processId() });
    },
    async getPendingChange(id) {
      return pending.get(id) ?? null;
    },
    async claimUndo(receiptId, expiresAt, now = Date.now()) {
      for (const [id, until] of undone) if (until <= now) undone.delete(id);
      if (undone.has(receiptId)) return false;
      undone.set(receiptId, expiresAt);
      return true;
    },
    async releaseUndo(receiptId) {
      undone.delete(receiptId);
    },
    async removePendingChange(id) {
      pending.delete(id);
    },
    async listPendingChanges() {
      return [...pending.values()];
    },
    async movePath(from, to, settles) {
      if (settles !== undefined) pending.delete(settles);
      take(to);
      dropTargets(to);
      versions.relocate(from, to);
      const moved = (value: string) =>
        isWithinPath(from, value) ? to + value.slice(from.length) : value;
      for (const grant of grants.values()) grant.path = moved(grant.path);
      relocateTargets(from, to);
      for (const entries of bookmarks.values())
        for (const entry of entries) entry.path = moved(entry.path);
      for (const [path, entries] of [...properties])
        if (isWithinPath(from, path)) {
          properties.delete(path);
          properties.set(moved(path), entries);
        }
    },
  };
  /** Remove and return every record at or under a path. */
  function take(path: string) {
    const taken: Omit<Detached, "links"> = {
      grants: [],
      bookmarks: [],
      properties: [],
    };
    for (const [id, grant] of grants)
      if (isWithinPath(path, grant.path)) {
        taken.grants.push(grant);
        grants.delete(id);
      }
    for (const [userId, entries] of bookmarks) {
      for (const entry of entries)
        if (isWithinPath(path, entry.path))
          taken.bookmarks.push([userId, entry]);
      bookmarks.set(
        userId,
        entries.filter((entry) => !isWithinPath(path, entry.path)),
      );
    }
    for (const [propertyPath, entries] of [...properties])
      if (isWithinPath(path, propertyPath)) {
        taken.properties.push([propertyPath, entries]);
        properties.delete(propertyPath);
      }
    return taken;
  }
  return {
    store,
    users,
    grants,
    groups,
    shares,
    trash,
    properties,
    homes,
    homeContainers,
    pending,
  };
}

/**
 * One index of `root`, brought in line with the disk before every query, as
 * the search worker keeps its own: tests always search the current disk, and
 * a page's cursor continues on the next query.
 */
export function crawlingSearchService(root: string): SearchService {
  let built: Promise<SearchIndex> | null = null;
  const current = async () => {
    if (!built) {
      const index = createSearchIndex();
      built = crawl(index, root).then(() => index);
      return built;
    }
    const index = await built;
    await reconcile(index, root, (work) => work());
    return index;
  };
  return {
    async search(request) {
      return { ...(await current()).search(request), complete: true };
    },
    async usage() {
      return (await current()).bytesAt("") ?? 0;
    },
  };
}

/**
 * Searches inside files answered from the content index file `file`, as the search worker does;
 * with `meaning`, also by the vectors its store holds and `embed` gives a search.
 */
export function indexedContentSearch(
  file: string,
  meaning?: {
    open: () => ContentVectorsReader | null;
    embed: (text: string) => Float32Array | null;
  },
): ContentSearchService {
  const withReader = <T>(read: (reader: ContentIndexReader | null) => T) => {
    const reader = ContentIndex.openReader(file);
    try {
      return read(reader);
    } finally {
      reader?.close();
    }
  };
  return {
    search: async (request) =>
      withReader((reader) => {
        const vectors = meaning?.open() ?? null;
        try {
          const vector = meaning?.embed(request.text) ?? null;
          return ContentSearch.answer(
            reader,
            request,
            vectors && vector ? { vectors, vector } : null,
          );
        } finally {
          vectors?.close();
        }
      }),
    snippets: async (query, hits) =>
      withReader((reader) => ContentSearch.snippets(reader, query, hits)),
  };
}

/** The outcome of a move or copy that tests expect to have transferred its item. */
export function transferredOf(outcome: TransferOutcome) {
  if (outcome.kind !== "transferred")
    throw new Error(
      outcome.kind === "clash"
        ? `Expected the item to be transferred, but its name “${outcome.name}” was taken.`
        : outcome.kind === "cancelled"
          ? "Expected the item to be transferred, but its transfer was cancelled."
          : `Expected the item to be transferred, but its outcome is not known: ${outcome.message}`,
    );
  return outcome;
}
