import * as Effect from "effect/Effect";
import * as Session from "./implementation/session";
import { z } from "zod";
import type { DriveFailure } from "./contracts/drive";
import { io } from "./implementation/drive";
import type { DriveStore } from "./drive-store";

export type AuthApi = {
  getSession: (options: { headers: Headers }) => Promise<unknown>;
};

export type AuthLike = {
  api: AuthApi;
};

export const GroupedList = z.enum(["files", "recent", "shared", "starred"]);
export type GroupedList = z.infer<typeof GroupedList>;

export const ListGrouping = z.enum(["group", "none"]);
export type ListGrouping = z.infer<typeof ListGrouping>;

export const UserPreferences = z.object({
  view: z.enum(["list", "grid"]),
  sortField: z.enum(["name", "type", "modified", "size"]),
  sortDirection: z.enum(["asc", "desc"]),
  groupLists: z.boolean(),
  listGrouping: z.partialRecord(GroupedList, ListGrouping),
});
export type UserPreferences = z.infer<typeof UserPreferences>;

export type PreferencesStore = {
  readonly effects?: {
    readonly get: (
      userId: string,
    ) => Effect.Effect<UserPreferences | null, DriveFailure>;
    readonly set: (
      userId: string,
      preferences: UserPreferences,
    ) => Effect.Effect<UserPreferences, DriveFailure>;
  };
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

export const createContextEffect = Effect.fn("Context.create")(function* ({
  auth,
  headers,
  preferences,
  drive,
}: CreateContextOptions) {
  const { session, valid } = yield* Session.read(() =>
    auth.api.getSession({ headers }),
  );
  return {
    headers,
    session,
    sessionStillValid: valid,
    preferences,
    drive,
  };
});

export const createContext = (options: CreateContextOptions) =>
  createContextEffect(options).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );

type LiveContext = Effect.Success<ReturnType<typeof createContextEffect>>;
export type Context = Omit<LiveContext, "sessionStillValid"> & {
  sessionStillValid:
    | LiveContext["sessionStillValid"]
    | (() => Promise<boolean>);
};

export const verifySession = (valid: Context["sessionStillValid"]) =>
  Effect.isEffect(valid) ? valid : io("verify live session", valid);
