import { z } from "zod";

/**
 * A file request is a public upload link: visitors without an account can add
 * files to one folder and nothing else. They cannot list, read, overwrite or
 * delete anything, including what they uploaded.
 */
export type FileRequest = {
  id: string;
  token: string;
  path: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
  passwordHash: string | null;
  note: string | null;
  maxFileBytes: number | null;
  maxFiles: number | null;
  maxTotalBytes: number | null;
};

export type FileRequestSettings = Pick<
  FileRequest,
  | "expiresAt"
  | "passwordHash"
  | "note"
  | "maxFileBytes"
  | "maxFiles"
  | "maxTotalBytes"
>;

export type FileRequestUsage = { files: number; bytes: number };

/** `received` counts finished uploads only. */
export type FileRequestSummary = FileRequest & {
  received: FileRequestUsage;
};

export type FileRequestUpload = {
  id: string;
  requestId: string;
  /** SHA-256 of the uploader's browser cookie; only that browser may resume it. */
  uploaderHash: string;
  size: number;
  createdAt: number;
};

export type Reservation =
  | { kind: "reserved" }
  | { kind: "file-limit" }
  | { kind: "byte-limit" }
  | { kind: "busy" }
  /** The disk cannot hold this upload on top of every unfinished one. */
  | { kind: "no-space" }
  | { kind: "unavailable" };

export type FileRequestStore = {
  create(request: FileRequest): Promise<void>;
  getByToken(token: string): Promise<FileRequest | null>;
  getById(id: string): Promise<FileRequest | null>;
  list(userId: string): Promise<FileRequestSummary[]>;
  update(
    id: string,
    userId: string,
    settings: FileRequestSettings,
  ): Promise<FileRequest | null>;
  revoke(id: string, userId: string): Promise<void>;
  /**
   * Atomically reserve quota for one upload of `size` bytes. Unfinished uploads
   * created before `activeSince` are abandoned and no longer hold quota.
   * `maxPendingBytes` bounds this upload plus every link's unfinished ones, so
   * uploads admitted together cannot overrun the disk; null when unknown.
   */
  reserve(
    upload: FileRequestUpload,
    options: {
      activeSince: number;
      maxActive: number;
      maxPendingBytes: number | null;
    },
  ): Promise<Reservation>;
  /** Finished uploads plus reservations of uploads active since `activeSince`. */
  usage(requestId: string, activeSince: number): Promise<FileRequestUsage>;
  getUpload(id: string): Promise<FileRequestUpload | null>;
  finishUpload(id: string, name: string, finishedAt: number): Promise<void>;
  /** Release the reservation of an unfinished upload its uploader cancelled. */
  releaseUpload(id: string): Promise<void>;
  /** Forget unfinished reservations created before `cutoff`. */
  releaseAbandoned(cutoff: number): Promise<void>;
};

/** Staged tus uploads expire after a day; their reservations end with them. */
export const reservationLifetimeMs = 24 * 60 * 60 * 1000;
/** Largest single upload when the owner sets no lower limit (1 TiB). */
export const fileRequestMaxBytes = 2 ** 40;

const optionalLimit = (max: number) =>
  z.number().int().min(1).max(max).nullable();

export const fileRequestLimitsSchema = z.object({
  expiresAt: z.number().int().nullable(),
  note: z.string().trim().max(1000).nullable(),
  maxFileBytes: optionalLimit(fileRequestMaxBytes),
  maxFiles: optionalLimit(100_000),
  maxTotalBytes: optionalLimit(2 ** 50),
});

function availability(request: Pick<FileRequest, "expiresAt">, now: number) {
  return request.expiresAt !== null && request.expiresAt <= now
    ? ({ kind: "expired" } as const)
    : ({ kind: "available" } as const);
}

/**
 * The largest file an uploader may still send under the owner's size limits, or null when the
 * owner set none (`fileRequestMaxBytes` still applies then).
 */
function maxUploadBytes(
  request: Pick<FileRequest, "maxFileBytes" | "maxTotalBytes">,
  received: FileRequestUsage,
): number | null {
  if (request.maxFileBytes === null && request.maxTotalBytes === null)
    return null;
  return Math.max(
    0,
    Math.min(
      request.maxFileBytes ?? fileRequestMaxBytes,
      request.maxTotalBytes === null
        ? fileRequestMaxBytes
        : request.maxTotalBytes - received.bytes,
    ),
  );
}

export const FileRequest = { availability, maxUploadBytes } as const;
