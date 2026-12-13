import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { DriveFailure, check, io } from "@nimbus/api/drive-runtime";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Staging } from "@nimbus/api/staging";
import type { DriveStore } from "@nimbus/api/drive-store";
import { recordAudit } from "@nimbus/api/audit";
import { reservationLifetimeMs } from "@nimbus/api/file-request";
import { FileVersions } from "@nimbus/api/file-versions";
import { withMutation } from "@nimbus/api/file-mutations";
import { PendingChanges } from "@nimbus/api/pending-changes";
import { isFsError } from "@nimbus/api/safe-path";
import { getConfigRoot } from "./storage-paths";
import { UploadLocks } from "./upload-locks";

const day = 24 * 60 * 60 * 1000;

const inspect = (file: string) =>
  io("inspect retention candidate", () => lstat(file));

const remove = (file: string, recursive = false) =>
  io("remove expired data", () => rm(file, { recursive, force: true }));

const allExpired = Effect.fn("Maintenance.allExpired")(function* (
  files: readonly string[],
  cutoff: number,
) {
  for (const file of files) {
    const stats = yield* inspect(file).pipe(
      Effect.catchIf(
        ({ cause }) => isFsError(cause, "ENOENT"),
        () => Effect.succeed(null),
      ),
    );
    if (stats && (!stats.isFile() || stats.mtimeMs >= cutoff)) return false;
  }
  return true;
});

const cleanFiles = Effect.fn("Maintenance.cleanFiles")(function* (
  directory: string,
  cutoff: number,
  groupUploads: boolean,
) {
  const groups = new Map<string, string[]>();
  const entries = yield* io("list retention candidates", () =>
    readdir(directory, { withFileTypes: true }),
  ).pipe(
    Effect.catchIf(
      ({ cause }) => isFsError(cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
  );
  for (const entry of entries) {
    if (groupUploads && entry.isDirectory() && entry.name.endsWith(".copy")) {
      // A folder copy's staging tree, left behind if Nimbus stopped while copying.
      const folder = path.join(directory, entry.name);
      if (!Staging.isHeld(folder) && (yield* inspect(folder)).mtimeMs < cutoff)
        yield* remove(folder, true);
      continue;
    }
    if (!entry.isFile()) continue;
    const key = groupUploads
      ? entry.name.replace(/\.(json|done(?:\.tmp)?)$/, "")
      : entry.name;
    const filenames = groups.get(key) ?? [];
    filenames.push(path.join(directory, entry.name));
    groups.set(key, filenames);
  }
  for (const [key, filenames] of groups) {
    if (!(yield* allExpired(filenames, cutoff))) continue;
    if (!groupUploads) {
      for (const filename of filenames) yield* remove(filename);
      continue;
    }
    // A request may resume the upload between listing and deleting, here or on another server
    // during an update: decide again holding its lock, which every tus request writes under,
    // over every file the upload may have by now.
    const companions = ["", ".json", ".done", ".done.tmp"].map((suffix) =>
      path.join(directory, key + suffix),
    );
    yield* UploadLocks.holdEffect(
      key,
      Effect.gen(function* () {
        if (!(yield* allExpired(companions, cutoff))) return;
        for (const filename of companions) yield* remove(filename);
      }),
    );
  }
});

export const cleanExpiredDataEffect = Effect.fn("Maintenance.cleanExpiredData")(
  function* (
    store: Pick<
      DriveStore,
      | "listTrash"
      | "getTrash"
      | "removeTrash"
      | "removePendingChange"
      | "fileRequests"
      | "versions"
      | "pruneRevokedShares"
    >,
    dataRoot: string,
    at?: number,
    config?: string,
  ) {
    const now = at ?? (yield* Clock.currentTimeMillis);
    const configRoot =
      config ??
      (yield* check("locate config root", () => getConfigRoot(dataRoot)));
    const internal = path.join(dataRoot, ".nimbus");
    // Each item and step on its own: one that fails, such as a trashed folder holding another
    // user's files Nimbus may not delete, must not keep the rest from being cleaned every hour.
    const failures: string[] = [];
    const attempt = <A>(what: string, work: Effect.Effect<A, DriveFailure>) =>
      Effect.catch(work, ({ cause }) =>
        Effect.sync(() => {
          failures.push(
            `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }),
      );
    for (const listed of yield* io("list trash", () => store.listTrash(null))) {
      if (listed.expiresAt > now) continue;
      yield* attempt(
        `deleting expired trash item ${listed.id} (${listed.path})`,
        withMutation(
          [],
          { userId: "maintenance" },
          Effect.gen(function* () {
            const item = yield* io("recheck trash expiry", () =>
              store.getTrash(listed.id),
            );
            if (!item || item.expiresAt > now) return;
            yield* FileVersions.discardEffect(
              store.versions,
              dataRoot,
              FileVersions.trashLocation(item.id),
            );
            yield* remove(path.join(internal, "trash", item.id), true);
            yield* io("drop expired trash record", () =>
              store.removeTrash(item.id),
            );
            yield* PendingChanges.forgetTrashItemEffect(store, item.id);
            yield* check("audit trash expiry", () =>
              recordAudit({
                action: "trash.expired",
                actor: { type: "system" },
                target: { type: "path", id: item.path },
                details: { trashId: item.id, deletedBy: item.deletedBy },
              }),
            );
          }),
          { trash: [listed.id] },
        ),
      );
    }
    yield* attempt(
      "listing staging folders",
      Effect.gen(function* () {
        const dirs = yield* io("read staging directories", () =>
          Staging.directories(dataRoot),
        );
        for (const dir of dirs)
          yield* attempt(
            `cleaning staging folder ${dir}`,
            cleanFiles(dir, now - day, true),
          );
      }),
    );
    yield* attempt(
      "releasing abandoned file request uploads",
      io("release abandoned reservations", () =>
        store.fileRequests.releaseAbandoned(now - reservationLifetimeMs),
      ),
    );
    yield* attempt(
      "removing expired revoked-link records",
      io("prune revoked shares", () => store.pruneRevokedShares(now)),
    );
    yield* attempt(
      "removing expired versions",
      FileVersions.cleanupEffect(store.versions, dataRoot, now),
    );
    yield* attempt(
      "removing old thumbnails",
      cleanFiles(
        path.join(configRoot, "cache", "thumbnails"),
        now - 30 * day,
        false,
      ),
    );
    if (failures.length)
      return yield* new DriveFailure({
        operation: "retention cleanup",
        cause: new Error(
          `${failures.length} retention ${failures.length === 1 ? "step" : "steps"} failed, and the rest was cleaned: ${failures.join("; ")}`,
        ),
      });
  },
);

export const cleanExpiredData = (
  ...args: Parameters<typeof cleanExpiredDataEffect>
) =>
  cleanExpiredDataEffect(...args).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
