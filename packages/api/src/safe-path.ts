import { VersionConflict } from "./contracts/versions";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { getDataRoot } from "./data-root";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import { TRPCError } from "@trpc/server";
import {
  DriveFailure,
  DriveRefusal,
  PathError,
  type SafePath,
} from "./contracts/drive";
import * as Drive from "./implementation/drive";
export { PathError };
export const isPathError = Schema.is(PathError);
const isVersionConflict = Schema.is(VersionConflict);
const isDriveFailure = Schema.is(DriveFailure);
export { symbolicLinkRefused } from "./implementation/drive";
export type SafePathResult = SafePath;

export const isWithinPath = (parent: string, child: string) =>
  parent === "" || parent === child || child.startsWith(`${parent}/`);

export const isFsError = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

/** One native batch per directory keeps the 50,000-entry listing off the fiber scheduler. */
async function statChildren(directory: string, names: readonly string[]) {
  const stats: (import("node:fs").Stats | null)[] = Array.from(
    { length: names.length },
    () => null,
  );
  let next = 0;
  async function readNext() {
    while (next < names.length) {
      const index = next++;
      const name = names[index];
      if (name === undefined) continue;
      try {
        stats[index] = await lstat(path.join(directory, name));
      } catch (cause) {
        if (!isFsError(cause, "ENOENT") && !isFsError(cause, "ENOTDIR"))
          throw cause;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(names.length, 64) }, readNext),
  );
  return stats;
}

const driveLayer = Layer.succeed(Drive.Drive, {
  root: getDataRoot,
  join: path.join,
  locate: (requested) =>
    Effect.try({
      try: () => lexicalSafePath(requested),
      catch: (cause) =>
        isPathError(cause)
          ? cause
          : new DriveFailure({ operation: "resolve path", cause }),
    }),
  stat: (absolute) =>
    Drive.io("lstat", () => lstat(absolute)).pipe(
      Effect.catchIf(
        ({ cause }) =>
          isFsError(cause, "ENOENT") || isFsError(cause, "ENOTDIR"),
        () => Effect.succeed(null),
      ),
    ),
  statChildren: (directory, names) =>
    Drive.io("stat children", () => statChildren(directory, names)),
  names: (absolute) =>
    Drive.io("readdir", () => readdir(absolute, { withFileTypes: true })).pipe(
      Effect.map((entries) =>
        entries
          .filter((entry) => entry.isFile() || entry.isDirectory())
          .map((entry) => entry.name),
      ),
    ),
});

export const driveError = (
  error: DriveFailure | DriveRefusal | PathError | VersionConflict,
) =>
  isDriveFailure(error)
    ? error.cause
    : isVersionConflict(error)
      ? error
      : new TRPCError({ code: error.code, message: error.message });

export const runDrive = <A>(
  program: Effect.Effect<
    A,
    DriveFailure | DriveRefusal | PathError | VersionConflict,
    Drive.Drive
  >,
) =>
  program.pipe(
    Effect.provide(driveLayer),
    Effect.mapError(driveError),
    Effect.runPromise,
  );

/** Callers outside the API distinguish a PathError from a failed system call. */
export const resolveSafePath = (requested: string) =>
  Drive.resolve(requested).pipe(
    Effect.provide(driveLayer),
    Effect.mapError((error) => (isPathError(error) ? error : error.cause)),
    Effect.runPromise,
  );

/**
 * The checks of `resolveSafePath` that read nothing from disk. A permission check on its result
 * runs before the path is looked up, so refusing someone says nothing about what is there,
 * not even that a symbolic link is; `resolveSafePath` must still run before the path is used.
 */
export function lexicalSafePath(requested: string): SafePathResult {
  const root = getDataRoot();
  if (
    path.isAbsolute(requested) ||
    requested.includes("\\") ||
    /[\x00-\x1f]/.test(requested)
  ) {
    throw new PathError({
      code: "BAD_REQUEST",
      message: "Use a path inside your drive.",
    });
  }
  const absolute = path.resolve(root, requested);
  const nativeRelative = path.relative(root, absolute);
  if (
    nativeRelative === ".." ||
    nativeRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(nativeRelative)
  ) {
    throw new PathError({
      code: "BAD_REQUEST",
      message: "Use a path inside your drive.",
    });
  }
  const segments = nativeRelative ? nativeRelative.split(path.sep) : [];
  if (segments.some((segment) => segment.toLowerCase() === ".nimbus")) {
    throw new PathError({
      code: "FORBIDDEN",
      message: "Nimbus internal storage is private.",
    });
  }
  return { absolute, relative: segments.join("/") };
}

/**
 * Whether an error carries a tRPC error code: a TRPCError, or a PathError thrown by
 * `resolveSafePath` for callers that do not go through `safePath`.
 */
export function isApiError(error: unknown, code: TRPCError["code"]) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}
