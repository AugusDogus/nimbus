import * as Effect from "effect/Effect";
import * as Session from "./implementation/session";
import { z } from "zod";
import type { DriveStore } from "./drive-store";

export type AuthApi = {
  getSession: (options: { headers: Headers }) => Promise<unknown>;
};

export type AuthLike = {
  api: AuthApi;
};

/**
 * The lists that can show their items in groups, each by its own key: a folder (`files`) by
 * type, Recent by day, Shared by owner, Starred by folder.
 */
export const GroupedList = z.enum(["files", "recent", "shared", "starred"]);
export type GroupedList = z.infer<typeof GroupedList>;

/** A list's own grouping choice: grouped by the list's key, or one run of items. */
export const ListGrouping = z.enum(["group", "none"]);
export type ListGrouping = z.infer<typeof ListGrouping>;

/** File browser preferences, validated wherever they enter: API input and stored rows. */
export const UserPreferences = z.object({
  view: z.enum(["list", "grid"]),
  sortField: z.enum(["name", "type", "modified", "size"]),
  sortDirection: z.enum(["asc", "desc"]),
  /** Whether a list without a choice of its own in `listGrouping` is grouped. */
  groupLists: z.boolean(),
  /** The lists with a grouping of their own, which `groupLists` does not change. */
  listGrouping: z.partialRecord(GroupedList, ListGrouping),
});
export type UserPreferences = z.infer<typeof UserPreferences>;

export type PreferencesStore = {
  getUserPreferences: (userId: string) => Promise<UserPreferences | null>;
  setUserPreferences: (
    userId: string,
    preferences: UserPreferences,
  ) => Promise<UserPreferences>;
};

export type CreateContextOptions = {
  auth: AuthLike;
  headers: Headers;
  preferences: PreferencesStore;
  drive: DriveStore;
};

export async function createContext({
  auth,
  headers,
  preferences,
  drive,
}: CreateContextOptions) {
  const { session, valid } = await Session.read(() =>
    auth.api.getSession({ headers }),
  ).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
  return {
    headers,
    session,
    sessionStillValid: () =>
      valid.pipe(
        Effect.mapError((error) => error.cause),
        Effect.runPromise,
      ),
    preferences,
    drive,
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
