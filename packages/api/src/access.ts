import * as Effect from "effect/Effect";
import * as Accounts from "./implementation/access";
import { driveError, io, type DriveFailure } from "./drive-runtime";
import type { DriveUser, Grant, Permission } from "./drive-store";

const rank = { read: 1, write: 2, admin: 3 } as const;

const parentOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/**
 * A user's grants arranged for path questions: the strongest permission granted
 * at each path, and every path at or above a grant. Checking a path walks its
 * ancestors, so a check costs its depth, not the number of grants.
 */
type GrantIndex = { ranks: Map<string, number>; browsable: Set<string> };

function indexGrants(grants: readonly Grant[]): GrantIndex {
  const ranks = new Map<string, number>();
  const browsable = new Set<string>();
  for (const grant of grants) {
    ranks.set(
      grant.path,
      Math.max(ranks.get(grant.path) ?? 0, rank[grant.permission]),
    );
    for (let path = grant.path; !browsable.has(path); path = parentOf(path)) {
      browsable.add(path);
      if (path === "") break;
    }
  }
  return { ranks, browsable };
}

/** The strongest permission that applies at `requested`, from grants on it or its ancestors. */
function rankAt(index: GrantIndex, requested: string) {
  let best = 0;
  for (let path = requested; ; path = parentOf(path)) {
    best = Math.max(best, index.ranks.get(path) ?? 0);
    if (path === "") return best;
  }
}

export const canAccess = (
  grants: readonly Grant[],
  requested: string,
  required: Permission,
) => rankAt(indexGrants(grants), requested) >= rank[required];

/** One grant cache per store. A new epoch invalidates grants, group changes and bans together. */
type AccessStore = Parameters<typeof Accounts.make>[0];
const accounts = new WeakMap<AccessStore, ReturnType<typeof Accounts.make>>();

export function lookupAccess(
  store: AccessStore,
  userId: string,
  epochRead?: Promise<number> | Effect.Effect<number, DriveFailure>,
) {
  let account = accounts.get(store);
  if (!account) {
    account = Accounts.make(store, accessFor);
    accounts.set(store, account);
  }
  return account.lookup(
    userId,
    epochRead && !Effect.isEffect(epochRead)
      ? io("read access epoch", () => epochRead)
      : epochRead,
  );
}

export const getAccess = (
  store: AccessStore,
  userId: string,
  epochRead?: Promise<number>,
) =>
  lookupAccess(store, userId, epochRead).pipe(
    Effect.mapError(driveError),
    Effect.runPromise,
  );

export function accessFor(user: DriveUser, grants: Grant[]) {
  const isAdmin = user.role.split(",").includes("admin");
  const index = indexGrants(grants);
  const can = (requested: string, permission: Permission) =>
    isAdmin || rankAt(index, requested) >= rank[permission];
  const canBrowse = (requested: string) =>
    requested === "" ||
    index.browsable.has(requested) ||
    can(requested, "read");
  return {
    user,
    grants,
    isAdmin,
    can,
    canBrowse,
    require(requested: string, permission: Permission) {
      if (!can(requested, permission))
        throw driveError(Accounts.denied(permission));
    },
    requireAdmin() {
      if (!isAdmin) throw driveError(Accounts.adminDenied());
    },
  };
}

export type Access = ReturnType<typeof accessFor>;

export const permissionFor = (access: Access, path: string): Permission =>
  access.can(path, "admin")
    ? "admin"
    : access.can(path, "write")
      ? "write"
      : "read";
