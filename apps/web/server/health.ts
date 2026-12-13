import * as Effect from "effect/Effect";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ServerFailure } from "./contracts/server";
import * as ReadinessChecks from "./implementation/readiness";

export type {
  ReadinessCheck,
  ReadinessFailure,
  ReadinessResult,
} from "./implementation/readiness";
export type ReadinessOptions = {
  /** Proves the database accepts writes; resolves when it does. */
  query: () => Promise<unknown>;
  dataRoot: string;
  configRoot: string;
  timeoutMs: number;
};

/** Keep unlink with the native write even if the probe times out before the write completes. */
async function probeWritable(directory: string, root: string) {
  if (!(await stat(root)).isDirectory())
    throw new Error(`${root} is not a directory.`);
  await mkdir(directory, { recursive: true });
  const probe = path.join(directory, `.health-${randomUUID()}`);
  try {
    await writeFile(probe, "");
  } finally {
    await rm(probe, { force: true });
  }
}

const probe = (run: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new ServerFailure({
        message:
          cause instanceof Error
            ? cause.message
            : "The check failed for an unknown reason.",
        cause,
      }),
  });

const checkEffect = (options: ReadinessOptions) =>
  ReadinessChecks.check(
    {
      database: probe(options.query),
      // A probe file directly in the data root would refresh every open view. Check the root
      // itself with access(2) and write under .nimbus, which the watcher ignores.
      dataRoot: probe(async () => {
        await probeWritable(
          path.join(options.dataRoot, ".nimbus"),
          options.dataRoot,
        );
        await access(options.dataRoot, constants.W_OK);
      }),
      configRoot: probe(() =>
        probeWritable(options.configRoot, options.configRoot),
      ),
    },
    options.timeoutMs,
  );

/** Health probes are public. Share concurrent checks and count the probe itself toward the TTL. */
function cachedEffect(options: () => ReadinessOptions, ttlMs: number) {
  return Effect.runSync(
    ReadinessChecks.cached(
      Effect.suspend(() => checkEffect(options())),
      ttlMs,
    ),
  );
}

function cached(options: () => ReadinessOptions, ttlMs: number) {
  const read = cachedEffect(options, ttlMs);
  return () => Effect.runPromise(read);
}

export const Readiness = {
  check: (options: ReadinessOptions) => Effect.runPromise(checkEffect(options)),
  cached,
  cachedEffect,
} as const;
