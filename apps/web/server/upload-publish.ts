import { mkdir } from "node:fs/promises";
import { UploadLocks } from "./upload-locks";
import path from "node:path";
import { getDataRoot } from "@nimbus/api/data-root";
import * as Uploads from "./implementation/uploads";
import { FileVersions, type ContentDrive } from "@nimbus/api/file-versions";
import type { FileRequestStore } from "@nimbus/api/file-request";
import { UploadStore } from "./upload-store";

/** Staged tus uploads expire, with their reservations, after this long. */
export const uploadStagingLifetimeMs = 24 * 60 * 60 * 1000;

/**
 * The staging store for every tus endpoint. Signed-in uploads and file
 * requests share its directory, retention and hardlink publishing. The store
 * keeps its state on disk, so each route bundle may hold its own instance.
 */
export async function uploadStaging() {
  const directory = path.join(getDataRoot(), ".nimbus", "uploads");
  await mkdir(directory, { recursive: true });
  return new UploadStore({
    directory,
    expirationPeriodInMilliseconds: uploadStagingLifetimeMs,
  });
}

/**
 * What to do when the uploaded name is already taken in its folder: number the
 * new file, or replace the existing file and keep its content as a version.
 */
export type PublishConflict =
  | { kind: "keep-both" }
  | { kind: "replace"; archivedBy: string };

export type PublishResult =
  | { kind: "published"; path: string; replaced: boolean }
  /** Published by an earlier attempt, at `path` when its marker names a place in the drive. */
  | { kind: "already-published"; path: string | null };

/**
 * Where an upload was published, from its completion marker: its path in the drive, or null
 * when the marker names a place outside it. "unfinished" when it was never published.
 */
export async function publishedLocation(
  store: UploadStore,
  uploadId: string,
): Promise<
  { kind: "unfinished" } | { kind: "published"; path: string | null }
> {
  const published = await store.publishedTo(uploadId);
  if (published === null) return { kind: "unfinished" };
  const relative = path.relative(getDataRoot(), published);
  return {
    kind: "published",
    path:
      relative && !relative.startsWith("..") && !path.isAbsolute(relative)
        ? relative.split(path.sep).join("/")
        : null,
  };
}

/**
 * A file request upload's ledger entry, recorded once it is published. A crash between
 * publishing and recording leaves the file published but uncounted; a resuming client's HEAD
 * finds the marker and records it here. Recording a finished upload again changes nothing.
 */
export async function recordPublishedUpload(
  store: UploadStore,
  fileRequests: Pick<FileRequestStore, "finishUpload">,
  uploadId: string,
) {
  const published = await publishedLocation(store, uploadId);
  if (published.kind === "unfinished") return;
  const name =
    published.path ??
    (await store.getUpload(uploadId)).metadata?.filename ??
    uploadId;
  await fileRequests.finishUpload(uploadId, name, Date.now());
}

/**
 * Put a staged upload at `destination`, replacing the file there. This is the
 * single commit point for replacing content through an upload: the previous
 * content is kept as a version before the new content takes its place.
 */
async function replaceWithUpload(
  store: UploadStore,
  drive: ContentDrive,
  uploadId: string,
  destination: { absolute: string; relative: string },
  conflict: Extract<PublishConflict, { kind: "replace" }>,
) {
  await store.replace(uploadId, destination.absolute, (incoming) =>
    FileVersions.commitReplacement({
      drive,
      dataRoot: getDataRoot(),
      path: destination.relative,
      incoming,
      archivedBy: conflict.archivedBy,
    }),
  );
}

export const uploads = Uploads.make({
  mkdir,
  location: publishedLocation,
  replace: replaceWithUpload,
});

/**
 * Runs each upload's publish step at most once at a time, since tus completion
 * (PATCH) and recovery (HEAD) can race, also on two server processes during an update: it
 * holds the upload's lock (UploadLocks), which no PATCH writes without, and publishes only an
 * upload that is complete and not yet published. Shared by both tus servers.
 */
export function createUploadFinisher(store: UploadStore) {
  type Publish = (
    metadata: Record<string, string | null> | undefined,
  ) => Promise<void>;
  /** Publish `id` if it is complete and unpublished; the caller holds its lock. */
  const publishIfComplete = async (id: string, publish: Publish) => {
    if (await store.isFinished(id)) return;
    const staged = await store.getUpload(id);
    if (staged.size === undefined || staged.offset !== staged.size) return;
    await publish(staged.metadata);
  };
  const pending = new Map<string, Promise<void>>();
  const finish = async (id: string, publish: Publish) => {
    const existing = pending.get(id);
    if (existing) return existing;
    const task = UploadLocks.hold(id, () => publishIfComplete(id, publish));
    pending.set(id, task);
    try {
      await task;
    } finally {
      pending.delete(id);
    }
  };
  return {
    finish,
    /**
     * A fully received upload whose publish failed would otherwise look
     * finished to a resuming client, which would then report success for a
     * file that is not in the drive. On HEAD, publish it now, or throw so the
     * client retries. Call it last in `onIncomingRequest`.
     *
     * The lock stays held into the HEAD handler (UploadLocks.holdThroughHandler), so the offset
     * it reports is the one checked here: bytes another server writes meanwhile wait for it.
     * `publish` publishes without taking the lock, which this already holds.
     */
    async recover(request: Request, id: string, publish: Publish) {
      if (request.method !== "HEAD") return;
      await UploadLocks.holdThroughHandler(request, id, () =>
        publishIfComplete(id, publish),
      );
    },
  };
}
