import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Schedule from "effect/Schedule";
import {
  type InstallerRequest,
  type InstallerAnswer,
  hasManifest,
} from "../contracts/supervisor";
import {
  UpdateRefusal,
  type InstallRequest,
  type FetchManifestEffect,
} from "../contracts/updates";
import type { TrustRoot } from "../updates/release-signature";

type InstallerSuccess = Extract<InstallerAnswer, { ok: true }>;
type Processes = {
  readonly list: Effect.Effect<number[], UpdateRefusal>;
  readonly kill: Effect.Effect<void, UpdateRefusal>;
};

export class InstallerHost extends Context.Service<
  InstallerHost,
  {
    readonly staging: string;
    readonly processes: Processes | null;
    readonly execute: (
      request: InstallerRequest,
    ) => Effect.Effect<InstallerSuccess, UpdateRefusal>;
    readonly trust: Effect.Effect<TrustRoot, UpdateRefusal>;
    readonly publish: (
      request: InstallRequest,
      trust: TrustRoot,
    ) => Effect.Effect<string, UpdateRefusal>;
    readonly log: (message: string) => void;
  }
>()("@nimbus/web/server/implementation/supervisor-installer/InstallerHost") {}

export const stopUpdateUser = Effect.fn("Supervisor.stopUpdateUser")(function* (
  processes: Processes,
) {
  const deadline = (yield* Clock.currentTimeMillis) + 10_000;
  let remaining = 10;
  const pass = Effect.gen(function* () {
    const left = yield* processes.list;
    if (left.length === 0) return false;
    if (remaining === 0 || (yield* Clock.currentTimeMillis) >= deadline)
      return yield* new UpdateRefusal({
        message: `Processes of the update user (${left.join(", ")}) still ran after being stopped ten times, so nothing was published: what they staged could still change. Restart the container.`,
      });
    remaining--;
    yield* processes.kill;
    return true;
  });
  yield* pass.pipe(
    Effect.repeat({
      while: (retry) => retry,
      times: 10,
      schedule: Schedule.spaced("100 millis"),
    }),
  );
});

export const makeInstaller = Effect.fn("Supervisor.makeInstaller")(
  function* () {
    const { staging, processes, execute, trust, publish, log } =
      yield* InstallerHost;
    const updateUser = yield* Semaphore.make(1);
    const stop = processes ? stopUpdateUser(processes) : Effect.void;
    const cleanup = stop.pipe(
      Effect.catchTags({
        UpdateRefusal: ({ message }) => Effect.sync(() => log(message)),
      }),
    );
    const once = Effect.fn("Supervisor.runUpdateUser")(function* (
      request: InstallerRequest,
    ) {
      return yield* execute(request).pipe(Effect.ensuring(cleanup));
    }, Effect.uninterruptible);
    const fetchManifest: FetchManifestEffect = Effect.fn(
      "Supervisor.fetchManifest",
    )(function* (source) {
      const fetched = yield* once({
        kind: "fetch",
        staging,
        source: source.base.href,
      });
      if (!hasManifest(fetched))
        return yield* new UpdateRefusal({
          message: "The installer did not send the manifest.",
        });
      return {
        manifest: new Uint8Array(Buffer.from(fetched.manifest, "base64")),
        signature: new Uint8Array(Buffer.from(fetched.signature, "base64")),
      };
    }, updateUser.withPermit);
    const clean = once({ kind: "clean", staging }).pipe(
      Effect.catchTags({
        UpdateRefusal: ({ message }) =>
          Effect.sync(() =>
            log(`could not remove the staged release: ${message}`),
          ),
      }),
    );
    const runInstaller = Effect.fn("Supervisor.installRelease")(function* (
      request: InstallRequest,
    ) {
      const keys = yield* trust;
      const { source, manifest, signature } = request;
      return yield* once({
        kind: "stage",
        staging,
        source,
        manifest,
        signature,
      }).pipe(
        Effect.andThen(stop),
        Effect.andThen(() => publish(request, keys)),
        Effect.ensuring(clean),
        Effect.uninterruptible,
      );
    }, updateUser.withPermit);
    return { fetchManifest, runInstaller };
  },
);
