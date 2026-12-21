import * as Effect from "effect/Effect";
import type { Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { remove as removeInput } from "../contracts/home-container-sharing";
import type { DriveStore } from "../drive-store";
import { Homes } from "../homes";
import { authorizeAdmin } from "./access";
import { io } from "./drive";
import * as FileRequests from "./file-requests";
import { exposure, setAllowed } from "./home-container-sharing";
import * as Shares from "./shares";
import { Sharing, manageablePath } from "./sharing";

const setting = {
  type: "setting",
  id: "allow_home_container_sharing",
  label: "Allow sharing the home folders container",
} as const;

export const inspect = Effect.fn("HomeSharing.inspect")(function* (
  drive: DriveStore,
  access: Access,
  path: string,
) {
  return yield* exposure(drive, yield* manageablePath(access, path));
});

export const review = Effect.fn("HomeSharing.review")(function* (
  drive: DriveStore,
  access: Access,
) {
  yield* authorizeAdmin(access);
  const [allowed, records, homes, users, groups] = yield* Effect.all(
    [
      io("read home sharing policy", () => drive.homeContainerSharingAllowed()),
      Homes.sharingOverContainersEffect(drive),
      io("list homes", () => drive.listHomes()),
      io("list accounts", () => drive.listUsers()),
      io("list groups", () => drive.listGroups()),
    ],
    { concurrency: 5 },
  );
  const email = (id: string) =>
    users.find((user) => user.id === id)?.email ?? "Removed account";
  return {
    allowed,
    homes: homes.length,
    containers: yield* Homes.containersEffect(drive),
    records: {
      grants: records.grants.map((grant) => ({
        id: grant.id,
        path: grant.path,
        permission: grant.permission,
        subject:
          grant.subject.type === "user"
            ? email(grant.subject.id)
            : `Group: ${groups.find((group) => group.id === grant.subject.id)?.name ?? "Removed group"}`,
      })),
      links: records.links.map((link) => ({
        id: link.id,
        path: link.targets[0],
        others: link.targets.length - 1,
        createdBy: email(link.createdBy),
        createdAt: link.createdAt,
      })),
      fileRequests: records.fileRequests.map((request) => ({
        id: request.id,
        path: request.path,
        createdBy: email(request.createdBy),
        createdAt: request.createdAt,
      })),
    },
  };
});

export const change = Effect.fn("HomeSharing.change")(function* (
  drive: DriveStore,
  access: Access,
  ownSession: boolean,
  allowed: boolean,
) {
  yield* authorizeAdmin(access);
  if (!ownSession)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "Only a server administrator signed in to their own account in the browser can change this setting, not while signed in as someone else or through an app password or MCP client. Nothing was changed. Sign in as yourself and try again.",
    });
  const previous = yield* setAllowed(drive, allowed, access.user.id);
  if (previous !== allowed) {
    const host = yield* Sharing;
    yield* host.audit(access.user, {
      action: "setting.changed",
      target: setting,
      details: { previous, allowed },
    });
  }
  return { allowed };
});

const gone = () =>
  new DriveRefusal({
    code: "NOT_FOUND",
    message:
      "This sharing was already removed or no longer covers the home folders container. Nothing was changed. Refresh the list.",
  });

export const remove = Effect.fn("HomeSharing.remove")(function* (
  drive: DriveStore,
  access: Access,
  input: typeof removeInput.Type,
) {
  yield* authorizeAdmin(access);
  const records = yield* Homes.sharingOverContainersEffect(drive);
  if (input.kind === "link") {
    const link = records.links.find((entry) => entry.id === input.id);
    if (!link) return yield* gone();
    return yield* Shares.remove(drive, access, link, {
      kind: "any",
      id: link.id,
    });
  }
  if (input.kind === "uploadLink") {
    const request = records.fileRequests.find((entry) => entry.id === input.id);
    if (!request) return yield* gone();
    return yield* FileRequests.remove(drive.fileRequests, access, request);
  }
  const grant = records.grants.find((entry) => entry.id === input.id);
  if (!grant) return yield* gone();
  const host = yield* Sharing;
  yield* io("remove home sharing grant", () => drive.removeGrant(grant.id));
  yield* host.activity(access.user, grant.path, {
    action: "access_removed",
    subject: grant.subject,
    permission: grant.permission,
  });
  yield* host.audit(access.user, {
    action: "grant.removed",
    target: { type: "path", id: grant.path },
    details: {
      subjectType: grant.subject.type,
      subjectId: grant.subject.id,
      permission: grant.permission,
    },
  });
});
