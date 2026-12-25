import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  DriveRefusal,
  type DriveFailure,
  type SafePath,
} from "../contracts/drive";
import {
  NameTaken,
  PartwayFailure,
  TransferCancelled,
} from "../contracts/transfers";
import { isApiError } from "../safe-path";
import type { DriveStore, LinkRemoval } from "../drive-store";
import type { IdentityMatch, IdentityTolerance } from "../transfer-receipt";
import type { relocate } from "./changes";
import { Drive } from "./drive";
import * as VacantPath from "./vacant-path";

type Step<A> = Effect.Effect<A, DriveFailure>;

export class TransferFiles extends Context.Service<
  TransferFiles,
  {
    readonly id: Effect.Effect<string>;
    readonly stat: (absolute: string) => ReturnType<Drive["Service"]["stat"]>;
    readonly copy: (from: string, to: string) => Step<void>;
    readonly mkdir: (absolute: string, recursive?: boolean) => Step<void>;
    readonly stage: (
      root: string,
      target: string,
    ) => Step<{ path: string; release: Effect.Effect<void> }>;
    readonly remove: (absolute: string) => Step<void>;
    readonly rename: (from: string, to: string) => Step<void>;
    readonly relocate: (
      store: DriveStore,
      change: Parameters<typeof relocate>[1],
    ) => Effect.Effect<readonly LinkRemoval[], DriveFailure | PartwayFailure>;
    readonly moveError: (cause: unknown, from: string, to: string) => unknown;
    readonly identity: (absolute: string) => Step<string>;
    readonly match: (
      absolute: string,
      identity: string,
      tolerance: IdentityTolerance,
    ) => Step<IdentityMatch>;
  }
>()("@nimbus/api/implementation/transfer-files/TransferFiles") {}

export const parentPath = (relative: string) =>
  relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
export const basename = (relative: string) =>
  relative.slice(relative.lastIndexOf("/") + 1);

export const checkCancelled = (signal: AbortSignal | undefined) =>
  signal?.aborted ? new TransferCancelled() : Effect.void;

export const mutable = (relative: string) =>
  relative
    ? Effect.void
    : new DriveRefusal({
        code: "BAD_REQUEST",
        message: "The drive root cannot be renamed, moved, or deleted.",
      });

export const unused = Effect.fn("TransferFiles.unused")(function* (
  absolute: string,
) {
  const files = yield* TransferFiles;
  if (yield* files.stat(absolute)) return yield* new NameTaken();
});

export const claim = Effect.fn("TransferFiles.claim")(function* (
  store: DriveStore,
  target: SafePath,
) {
  if ((yield* VacantPath.claim(store, target)).kind === "occupied")
    yield* unused(target.absolute);
});

export const partway = (error: DriveFailure) =>
  new PartwayFailure({ cause: error.cause });

export const withStaging = Effect.fn("TransferFiles.withStaging")(function* <
  A,
  E,
  R,
>(target: SafePath, use: (path: string) => Effect.Effect<A, E, R>) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  return yield* Effect.acquireUseRelease(
    files.stage(drive.root(), target.absolute),
    (staged) => use(staged.path),
    (staged) => staged.release,
  );
});

export const copyBatch = Effect.fn("TransferFiles.copyBatch")(function* (
  batch: readonly { from: string; to: string }[],
  signal: AbortSignal | undefined,
) {
  const files = yield* TransferFiles;
  // external: A native copy must finish before staging cleanup. Skip vanished or swapped entries.
  yield* Effect.forEach(
    batch,
    ({ from, to }) =>
      Effect.suspend(() =>
        signal?.aborted
          ? Effect.void
          : files.copy(from, to).pipe(
              Effect.uninterruptible,
              Effect.catchIf(
                ({ cause }) =>
                  isApiError(cause, "NOT_FOUND") ||
                  isApiError(cause, "FORBIDDEN"),
                () => Effect.void,
              ),
            ),
      ),
    { concurrency: 16, discard: true },
  );
});
