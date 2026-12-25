import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { driveError, driveLayer, io } from "@nimbus/api/drive-runtime";
import { getDataRoot } from "@nimbus/api/data-root";
import { FilesystemCapacity } from "@nimbus/api/filesystem-capacity";
import { isFsError } from "@nimbus/api/safe-path";
import { httpError } from "../http-error";
import { makeAdmission } from "../implementation/mcp-upload-claims";
import {
  handleUpload,
  McpUploads,
  noSpace,
} from "../implementation/mcp-uploads";
import type { DriveStore } from "@nimbus/api/drive-store";
import type { Database } from "./oauth/context";

export type McpUploadContext = {
  db: Database;
  drive: DriveStore;
  secret: string;
  startedAt: number;
  origins: ReadonlySet<string>;
  now: () => number;
  capacity: (directory: string) => Promise<FilesystemCapacity | null>;
};
export { MAX_RUNNING_PER_LINK } from "../implementation/mcp-upload-claims";
/** Free space above the floor, and the total bytes uploads had received just before it was read. */
export type SpareReading = { spare: number; receivedBefore: number };
/** How often, in received bytes, a running upload re-reads free space. */
const capacityCheckBytes = 64 * 1024 * 1024;

/** The nearest existing folder holding `absolute`, a path in the drive: where the file will land. */
async function landingFolder(absolute: string) {
  const root = getDataRoot();
  for (let folder = path.dirname(absolute); ; folder = path.dirname(folder)) {
    if (folder === root || path.dirname(folder) === folder) return root;
    try {
      if ((await stat(folder)).isDirectory()) return folder;
    } catch {
      // Not created yet: the file lands on its nearest existing parent's filesystem.
    }
  }
}

/**
 * Bytes that may still be written on the file's filesystem and the data root's, which holds
 * versions, keeping both floors free. Bytes received before the reading are on the disk, so
 * only those received after it count against it.
 */
async function readSpare(
  total: { bytes: number },
  context: McpUploadContext,
  folder: string,
): Promise<SpareReading | null> {
  const receivedBefore = total.bytes;
  const spare = FilesystemCapacity.spareBytes(
    await Promise.all([
      context.capacity(getDataRoot()),
      context.capacity(folder),
    ]),
    FilesystemCapacity.minimumFreeBytes,
  );
  return spare === null ? null : { spare, receivedBefore };
}

/** Why reading a request body stopped early, when it did. */
type BodyFailure =
  | { kind: "none" }
  | { kind: "floor" }
  | { kind: "interrupted" };

/**
 * `body`, read one chunk at a time as staging writes it. It fails once the bytes every upload
 * received since free space was last read pass what was spare then. Free space is read again
 * periodically, as other writers share the disk, and before failing, as another upload may
 * have failed and freed its bytes. It records why it failed, or that the client's body broke off.
 */
function receive(
  total: { bytes: number },
  body: ReadableStream<Uint8Array>,
  budget: { reading: SpareReading; reserved: number } | null,
  reread: () => Promise<SpareReading | null>,
) {
  const state: { failure: BodyFailure } = { failure: { kind: "none" } };
  let received = 0;
  let reading = budget?.reading ?? null;
  const passesFloor = (incoming: number) =>
    budget !== null &&
    reading !== null &&
    total.bytes - reading.receivedBefore + incoming + budget.reserved >
      reading.spare;
  const reader = body.getReader();
  let nextCheck = capacityCheckBytes;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          state.failure = { kind: "interrupted" };
          throw error;
        }
        if (chunk.done) {
          controller.close();
          return;
        }
        const size = chunk.value.byteLength;
        received += size;
        if (budget !== null && (received >= nextCheck || passesFloor(size))) {
          nextCheck = received + capacityCheckBytes;
          reading = (await reread()) ?? reading;
        }
        // Counted after the re-read: this chunk is not on the disk yet.
        total.bytes += size;
        if (passesFloor(0)) state.failure = { kind: "floor" };
        if (state.failure.kind === "floor") {
          await reader.cancel().catch(() => undefined);
          throw new Error("The upload would pass the free-space floor.");
        }
        controller.enqueue(chunk.value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** Whether replacing a file there copies its old content to the data root as a version. */
async function versionNeedsCopy(folder: string) {
  const [root, landing] = await Promise.all([
    stat(getDataRoot()),
    stat(folder),
  ]);
  return root.dev !== landing.dev;
}

/** Whether the drive file at `relative` is the staged file described by `incoming`. */
async function holds(
  relative: string,
  incoming: { dev: number; ino: number },
): Promise<"yes" | "no" | "unknown"> {
  try {
    const now = await lstat(path.join(getDataRoot(), relative));
    return now.dev === incoming.dev && now.ino === incoming.ino ? "yes" : "no";
  } catch (error) {
    return isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")
      ? "no"
      : "unknown";
  }
}

function makeUploads() {
  // Every byte received since the server started. It never decreases, so readings stay comparable.
  const total = { bytes: 0 };
  const withClaim = makeAdmission();
  return (context: McpUploadContext) =>
    Layer.succeed(McpUploads, {
      context,
      withClaim,
      received: () => total.bytes,
      receive: (body, budget, folder) =>
        receive(total, body, budget, () => readSpare(total, context, folder)),
      landingFolder: (absolute) =>
        io("locate upload filesystem", () => landingFolder(absolute)),
      versionNeedsCopy: (folder) =>
        io("compare upload filesystems", () => versionNeedsCopy(folder)),
      spare: (folder) =>
        io("read upload capacity", () => readSpare(total, context, folder)),
      stat: (file) => io("identify staged upload", () => stat(file)),
      holds: (relative, incoming) =>
        Effect.promise(() => holds(relative, incoming)),
      below: (base, parent) => path.posix.relative(base || ".", parent),
    });
}
const uploads = makeUploads();

function handle(
  context: McpUploadContext,
  request: Request,
  params: { token: string; rest: string },
): Promise<Response> {
  return handleUpload(request, params)
    .pipe(
      Effect.provide(Layer.merge(uploads(context), driveLayer)),
      Effect.mapError(driveError),
      Effect.runPromise,
    )
    .catch((error: unknown) => {
      if (isFsError(error, "ENOSPC") || isFsError(error, "EDQUOT")) {
        console.warn("[mcp] upload failed: the disk is full.");
        return noSpace();
      }
      return httpError(error);
    });
}
export const McpUpload = { handle } as const;
