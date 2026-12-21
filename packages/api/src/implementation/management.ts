import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { lookupAccess, type Access } from "../access";
import { DriveRefusal, type DriveFailure } from "../contracts/drive";
import type { GrantInput, SaveGroup } from "../contracts/management";
import type { DriveStore, DriveUser, Grant, Group } from "../drive-store";
import { withMutation } from "../file-mutations";
import { TopFolder } from "../top-folder";
import { authorize, authorizeAdmin } from "./access";
import { existing, io, resolve } from "./drive";
import { manageablePath } from "./sharing";
import { share } from "./home-container-sharing";

export class ManagementEvents extends Context.Service<
  ManagementEvents,
  {
    readonly grantChanged: (
      user: DriveUser,
      grant: Grant,
      action: "grant.added" | "grant.removed",
    ) => Effect.Effect<void, DriveFailure>;
    readonly groupSaved: (
      user: DriveUser,
      group: Group,
      created: boolean,
    ) => Effect.Effect<void, DriveFailure>;
    readonly groupRemoved: (
      user: DriveUser,
      group: Group,
    ) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/api/implementation/management/ManagementEvents") {}

export const capabilities = Effect.fn("Management.capabilities")(function* (
  access: Access,
  requested: string,
) {
  const { relative } = yield* resolve(requested);
  const segments = relative ? relative.split("/") : [];
  return {
    canRead: access.can(relative, "read"),
    canWrite: access.can(relative, "write"),
    canShare: access.can(relative, "admin"),
    isAdmin: access.isAdmin,
    ancestors: segments.map((_, depth) => {
      const path = segments.slice(0, depth).join("/");
      return { path, canWrite: access.can(path, "write") };
    }),
  };
});

export const me = Effect.fn("Management.me")(function* (
  store: DriveStore,
  access: Access,
) {
  const home = yield* io("read account home", () =>
    store.homeOf(access.user.id),
  );
  return {
    ...access.user,
    isAdmin: access.isAdmin,
    home,
    top: TopFolder.of(access, home),
  };
});

export const people = Effect.fn("Management.people")(function* (
  store: Pick<DriveStore, "listUsers">,
  access: Access,
  requested: string,
) {
  yield* manageablePath(access, requested);
  const users = yield* io("list account directory", () => store.listUsers());
  return users.flatMap(({ id, name, email, banned }) =>
    banned ? [] : [{ id, name, email }],
  );
});

export const permissions = Effect.fn("Management.permissions")(function* (
  store: Pick<DriveStore, "grantsForPath">,
  access: Access,
  requested: string,
) {
  const path = yield* manageablePath(access, requested);
  return yield* io("read path grants", () => store.grantsForPath(path));
});

const listGroups = (store: Pick<DriveStore, "listGroups">) =>
  io("list groups", () => store.listGroups());

const addGrant = Effect.fn("Management.addGrant")(function* (
  store: DriveStore,
  userId: string,
  path: string,
  input: GrantInput,
) {
  const access = yield* lookupAccess(store, userId);
  yield* authorize(access, path, "admin");
  yield* existing(path);
  const { subject, permission } = input;
  const found =
    subject.type === "user"
      ? yield* io("look up grant recipient", () => store.getUser(subject.id))
      : (yield* listGroups(store)).some((group) => group.id === subject.id);
  if (!found)
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message: "The selected user or group no longer exists.",
    });
  const random = yield* SecureRandom.SecureRandom;
  const grant = { id: yield* random.uuidV4(), path, subject, permission };
  yield* share(
    store,
    path,
    "grant",
    input.acknowledgeAllHomeFolders,
    io("save grant", () => store.saveGrant(grant)),
  );
  const events = yield* ManagementEvents;
  yield* events.grantChanged(access.user, grant, "grant.added");
});

export const grant = Effect.fn("Management.grant")(function* (
  store: DriveStore,
  userId: string,
  input: GrantInput,
) {
  const { relative } = yield* resolve(input.path);
  yield* withMutation(
    [],
    { userId },
    addGrant(store, userId, relative, input),
    { sharing: [relative] },
  );
});

export const revoke = Effect.fn("Management.revoke")(function* (
  store: Pick<DriveStore, "grantsForPath" | "removeGrant">,
  access: Access,
  path: string,
  id: string,
) {
  const grants = yield* permissions(store, access, path);
  const grant = grants.find((entry) => entry.id === id);
  if (!grant)
    return yield* new DriveRefusal({ code: "NOT_FOUND", message: "NOT_FOUND" });
  yield* io("remove grant", () => store.removeGrant(id));
  const events = yield* ManagementEvents;
  yield* events.grantChanged(access.user, grant, "grant.removed");
});

export const groups = Effect.fn("Management.groups")(function* (
  store: Pick<DriveStore, "listGroups">,
  access: Pick<Access, "isAdmin">,
) {
  const groups = yield* listGroups(store);
  return access.isAdmin
    ? groups
    : groups.map(({ id, name }) => ({ id, name, memberIds: [] }));
});

export const saveGroup = Effect.fn("Management.saveGroup")(function* (
  store: Pick<DriveStore, "listUsers" | "listGroups" | "saveGroup">,
  access: Access,
  input: SaveGroup,
) {
  yield* authorizeAdmin(access);
  const users = yield* io("list group candidates", () => store.listUsers());
  const ids = new Set(users.map(({ id }) => id));
  if (input.memberIds.some((id) => !ids.has(id)))
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "A selected group member no longer exists.",
    });
  const groups = yield* listGroups(store);
  if (
    groups.some((group) => group.name === input.name && group.id !== input.id)
  )
    return yield* new DriveRefusal({
      code: "CONFLICT",
      message: "A group with that name already exists.",
    });
  const random = yield* SecureRandom.SecureRandom;
  const group = {
    id: input.id ?? (yield* random.uuidV4()),
    name: input.name,
    memberIds: [...new Set(input.memberIds)],
  };
  yield* io("save group", () => store.saveGroup(group));
  const events = yield* ManagementEvents;
  yield* events.groupSaved(access.user, group, input.id === undefined);
});

export const removeGroup = Effect.fn("Management.removeGroup")(function* (
  store: Pick<DriveStore, "listGroups" | "removeGroup">,
  access: Access,
  id: string,
) {
  yield* authorizeAdmin(access);
  const group = (yield* listGroups(store)).find((entry) => entry.id === id);
  yield* io("remove group", () => store.removeGroup(id));
  if (group) {
    const events = yield* ManagementEvents;
    yield* events.groupRemoved(access.user, group);
  }
});
