import { mkdir } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  UpdateRefusal,
  type UpdateSettings,
  type FetchManifestEffect,
  type RunInstallerEffect,
  type InstallRequest,
  type ManifestFiles,
} from "../contracts/updates";
import { UpdateStorage } from "../implementation/update-state";
import { updater } from "../implementation/updater";
import { MAX_SIGNATURE_BYTES } from "./release-signature";
import { MAX_MANIFEST_BYTES } from "./release-manifest";
import { describe, ReleaseFiles } from "./release-files";
import type { UpdateSchedule } from "./update-schedule";
import { UpdateSource } from "./update-source";
import { answer, runPrune } from "./update-runtime";
export {
  BUILT_IN,
  type InstallRequest,
  type FetchManifestEffect,
  type RunInstallerEffect,
  type UpdateStatus,
} from "../contracts/updates";

export type RunInstaller = (
  request: InstallRequest,
) => Promise<{ ok: true; name: string } | { ok: false; message: string }>;

export type FetchManifest = (
  source: Extract<UpdateSource, { kind: "url" }>,
) => Promise<({ ok: true } & ManifestFiles) | { ok: false; message: string }>;

const CHECK_TIMEOUT_MS = 30_000;

export const fetchManifestHereEffect: FetchManifestEffect = Effect.fn(
  "Updater.fetchManifest",
)(function* (source) {
  const read = Effect.fn("Updater.fetchBytes")(function* (
    file: string,
    maxBytes: number,
  ) {
    const result = yield* Effect.promise(() =>
      UpdateSource.fetchBytes(UpdateSource.url(source, file), {
        maxBytes,
        timeoutMs: CHECK_TIMEOUT_MS,
      }),
    );
    if (!result.ok)
      return yield* new UpdateRefusal({ message: result.error.message });
    return result.value;
  });
  return {
    manifest: yield* read("manifest.json", MAX_MANIFEST_BYTES),
    signature: yield* read("manifest.sig", MAX_SIGNATURE_BYTES),
  };
});

export const fetchManifestHere: FetchManifest = (source) =>
  answer(
    fetchManifestHereEffect(source),
    (files) => ({ ok: true, ...files }) as const,
  );

const storage = ({ releases, log }: UpdateSettings) =>
  Layer.succeed(
    UpdateStorage,
    UpdateStorage.of({
      read: Effect.fn("UpdateStorage.read")(function* () {
        const result = yield* Effect.promise(() =>
          ReleaseFiles.read(releases, ReleaseFiles.empty()),
        );
        if (!result.ok)
          return yield* new UpdateRefusal({ message: result.message });
        return result.value;
      }),
      write: Effect.fn("UpdateStorage.write")((next) =>
        Effect.tryPromise({
          try: () => ReleaseFiles.write(releases, next),
          catch: (cause) =>
            new UpdateRefusal({
              cause,
              message: `Nimbus could not record the update state in ${releases} (${describe(cause)}), so this step did not happen. Check that the folder is writable.`,
            }),
        }).pipe(
          Effect.tapError(({ message }) => Effect.sync(() => log(message))),
        ),
      ),
    }),
  );

export const makeUpdater = Effect.fn("Updater.open")(function* (
  options: UpdateSettings & {
    fetchManifest?: FetchManifestEffect;
    runInstaller: RunInstallerEffect;
  },
) {
  const {
    releases,
    log,
    fetchManifest = fetchManifestHereEffect,
    runInstaller,
  } = options;
  yield* Effect.tryPromise({
    try: () => mkdir(releases, { recursive: true, mode: 0o755 }),
    catch: (cause) =>
      new UpdateRefusal({
        cause,
        message: `could not create ${releases} (${describe(cause)}), so no update can be installed or recorded there`,
      }),
  }).pipe(
    Effect.catchTags({
      UpdateRefusal: ({ message }) => Effect.sync(() => log(message)),
    }),
  );
  return yield* updater(options, fetchManifest, runInstaller).pipe(
    Effect.provide(storage(options)),
  );
});

const done = (effect: Effect.Effect<void, UpdateRefusal>) =>
  answer(effect, () => ({ ok: true }) as const);

export async function createUpdater({
  fetchManifest,
  runInstaller,
  ...options
}: UpdateSettings & {
  fetchManifest?: FetchManifest;
  runInstaller: RunInstaller;
}) {
  const service = await Effect.runPromise(
    makeUpdater({
      ...options,
      fetchManifest:
        fetchManifest &&
        Effect.fn("Updater.requestManifest")(function* (source) {
          const result = yield* Effect.promise(() => fetchManifest(source));
          if (!result.ok)
            return yield* new UpdateRefusal({ message: result.message });
          return { manifest: result.manifest, signature: result.signature };
        }),
      runInstaller: Effect.fn("Updater.requestInstallation")(
        function* (request) {
          const result = yield* Effect.promise(() => runInstaller(request));
          if (!result.ok)
            return yield* new UpdateRefusal({ message: result.message });
          return result.name;
        },
      ),
    }),
  );
  return {
    status: service.status,
    scheduling: service.scheduling,
    blocked: service.blocked,
    startRelease: () => Effect.runPromise(service.startRelease()),
    resolve: (name: string) =>
      answer(
        service.resolve(name),
        (resolved) => ({ ok: true, ...resolved }) as const,
      ),
    check: () =>
      answer(service.check(), (status) => ({ ok: true, status }) as const),
    install: () =>
      answer(service.install(), (name) => ({ ok: true, name }) as const),
    rollbackTarget: () =>
      answer(service.rollbackTarget(), (name) => ({ ok: true, name }) as const),
    recordFloor: () => done(service.recordFloor()),
    setSchedule: (schedule: UpdateSchedule) =>
      done(service.setSchedule(schedule)),
    markAutomatic: (day: string) => done(service.markAutomatic(day)),
    markPending: (name: string) => done(service.markPending(name)),
    clearPending: (name: string) => done(service.clearPending(name)),
    ran: (name: string | null) => done(service.ran(name)),
    prune: (running: readonly string[]) => runPrune(service.prune(running)),
  };
}

export type Updater = Awaited<ReturnType<typeof createUpdater>>;
