import * as Effect from "effect/Effect";
import { driveError } from "@nimbus/api/drive-runtime";
import { FileHashThread } from "./file-hash-thread";
import { make } from "./implementation/file-hash";

export { HASH_LIMIT_BYTES } from "./implementation/file-hash";
export type { HashResult } from "./contracts/details";

const thread = FileHashThread.start(
  () =>
    new Worker(new URL("./file-hash.thread.ts", import.meta.url), {
      type: "module",
      ref: false,
    }),
);

export const FileHashEffects = Effect.runSync(make(thread.hashEffect));

export const FileHash = {
  of: (relative: string, absolute: string, signal: AbortSignal) =>
    FileHashEffects.of(relative, absolute, signal).pipe(
      Effect.mapError(driveError),
      Effect.runPromise,
    ),
} as const;
