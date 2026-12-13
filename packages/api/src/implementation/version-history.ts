import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { lookupAccess, type Access } from "../access";
import { auditUser, recordAudit } from "../audit";
import { DriveRefusal } from "../contracts/drive";
import type { DriveStore } from "../drive-store";
import { ActivityActor, FileActivityQueue } from "../file-activity";
import { publishFileEvent } from "../file-events";
import { withMutation } from "../file-mutations";
import { FileVersions } from "../file-versions";
import { authorize } from "./access";
import { check, Drive, io, resolve } from "./drive";
import { readableFile, requireFile } from "./versions";

export const history = Effect.fn("VersionHistory.list")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
) {
  const target = yield* readableFile(access, requested);
  const versions = yield* FileVersions.historyEffect(
    store.versions,
    target.relative,
  );
  const authors = new Map<string, string>();
  for (const id of new Set(
    versions.flatMap((version) => version.archivedBy ?? []),
  )) {
    const user = yield* io("read version author", () => store.getUser(id));
    authors.set(id, user?.name ?? "Former user");
  }
  return versions.map(({ path: _path, archivedBy, ...version }) => ({
    ...version,
    archivedBy: archivedBy === null ? null : (authors.get(archivedBy) ?? null),
  }));
});

const restoreHeld = Effect.fn("VersionHistory.restoreHeld")(function* (
  store: DriveStore,
  userId: string,
  relative: string,
  id: string,
) {
  const drive = yield* Drive;
  const access = yield* lookupAccess(store, userId);
  yield* authorize(access, relative, "write");
  const target = yield* requireFile(relative);
  const result = yield* FileVersions.restoreEffect({
    drive: store,
    dataRoot: drive.root(),
    path: relative,
    id,
    archivedBy: access.user.id,
  });
  if (result.kind === "not-found")
    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message: "That version no longer exists. Refresh the version list.",
    });
  const ts = yield* Clock.currentTimeMillis;
  yield* check("record version restore", () => {
    publishFileEvent({ path: target.absolute, event: "change", ts });
    FileActivityQueue.record(relative, ActivityActor.of(access.user), {
      action: "version_restored",
    });
    recordAudit({
      action: "version.restored",
      actor: auditUser(access.user),
      target: { type: "path", id: relative },
      details: { versionId: id },
    });
  });
  return { restored: true };
});

export const restore = Effect.fn("VersionHistory.restore")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  id: string,
) {
  const { relative } = yield* resolve(requested);
  yield* authorize(access, relative, "write");
  const userId = access.user.id;
  return yield* withMutation(
    [relative],
    { userId },
    restoreHeld(store, userId, relative, id),
  );
});
