import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { requestClock } from "../testing/request-clock";
import {
  decodeUpdateAction,
  ReleaseState,
  UpdateRefusal,
  type UpdateSettings,
} from "../contracts/updates";
import { ReleaseFiles } from "../updates/release-files";
import { ReleaseSignature } from "../updates/release-signature";
import {
  clearInstallAttempt,
  openBundleDownload,
  stageReleaseEffect,
  publishReleaseEffect,
} from "./release-installer";
import { makeUpdateState, UpdateStorage } from "./update-state";
import { updater } from "./updater";

const settings: UpdateSettings = {
  releases: "/releases",
  storeOwner: 0,
  disabled: null,
  builtIn: {
    root: "/image",
    build: {
      channel: "edge",
      repository: "example/nimbus",
      commit: "b".repeat(40),
      sequence: 100,
      image: "example/nimbus:edge",
    },
  },
  trust: { ok: false, message: "no trusted keys" },
  source: {
    kind: "url",
    base: new URL("https://example.org/"),
    origin: "configured",
  },
  supervisorProtocol: 1,
  log: () => undefined,
};

it.effect(
  "an interruption during a state write preserves the durable downgrade floor for queued installs",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const finish = yield* Deferred.make<void>();
      const writes: ReleaseState[] = [];
      const state = yield* makeUpdateState(settings).pipe(
        Effect.provideService(UpdateStorage, {
          read: () => Effect.succeed(ReleaseFiles.empty()),
          write: Effect.fn("TestUpdates.write")(function* (
            value: ReleaseState,
          ) {
            clock.dispatched();
            yield* Deferred.await(finish);
            writes.push(value);
          }),
        }),
      );
      const first = yield* clock.fork(state.reserve(150));
      expect(state.watermark()).toBe(100);
      const [refusal] = yield* Effect.all(
        [
          Effect.flip(state.reserve(140)),
          Fiber.interrupt(first),
          Deferred.succeed(finish, undefined),
        ],
        { concurrency: 3 },
      );
      expect(state.watermark()).toBe(150);
      expect(writes.map((state) => state.watermarks)).toEqual([
        { "example/nimbus edge": 150 },
      ]);
      expect(refusal.message).toContain("no longer newer");
    }),
);

it.effect(
  "a failed activation leaves the previous state visible and blocks rollback",
  () =>
    Effect.gen(function* () {
      const state = yield* makeUpdateState(settings).pipe(
        Effect.provideService(UpdateStorage, {
          read: () =>
            Effect.succeed({
              ...ReleaseFiles.empty(),
              current: "active",
              previous: "earlier",
            }),
          write: () => new UpdateRefusal({ message: "read-only store" }),
        }),
      );
      const failed = yield* Effect.flip(
        state.record((current) => ({ ...current, current: "new" })),
      );
      expect(failed.message).toBe("read-only store");
      expect(state.get().current).toBe("active");
      expect((yield* Effect.flip(state.rollbackTarget())).message).toContain(
        "read-only store",
      );
    }),
);

it.effect(
  "the supervisor checks IPC sizes before parsing and records the failed check at its start time",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const trust = yield* Effect.promise(() =>
        ReleaseSignature.trustRoot(
          new TextEncoder().encode(
            '{"keys":[{"id":"test","publicKey":"11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="}]}',
          ),
        ),
      );
      if (!trust.ok)
        return yield* new UpdateRefusal({ message: trust.error.message });
      const writes: ReleaseState[] = [];
      const service = yield* updater(
        { ...settings, trust },
        Effect.fn("TestUpdates.fetch")(function* () {
          clock.dispatched();
          yield* clock.advance(1000);
          return {
            manifest: new Uint8Array(1),
            signature: new Uint8Array(4097),
          };
        }),
        () => new UpdateRefusal({ message: "installer invoked" }),
      ).pipe(
        Effect.provideService(UpdateStorage, {
          read: () => Effect.succeed(ReleaseFiles.empty()),
          write: (next) =>
            Effect.sync(() => {
              writes.push(next);
            }),
        }),
      );
      const failure = yield* Effect.flip(service.check());
      expect(failure.message).toContain("larger");
      expect(writes[0]?.lastCheck).toEqual({
        at: "1970-01-01T00:00:00.000Z",
        outcome: failure.message,
      });
      expect((yield* Effect.flip(service.install())).message).toContain(
        "no update to install",
      );
    }),
);

const decodeState = Schema.decodeUnknownEffect(ReleaseState);

it.effect(
  "old states gain a default schedule while invalid watermarks and schedule hours fail closed",
  () =>
    Effect.gen(function* () {
      const old = {
        current: null,
        previous: null,
        pending: null,
        lastCheck: null,
        watermarks: {},
      };
      expect(yield* decodeState(old)).toEqual(ReleaseFiles.empty());
      yield* Effect.flip(decodeState({ ...old, watermarks: { edge: -1 } }));
      yield* Effect.flip(
        decodeState({ ...old, schedule: { mode: "notify", hour: 24 } }),
      );
    }),
);

it.effect(
  "Settings accepts the closed update actions without paths, URLs or release names",
  () =>
    Effect.gen(function* () {
      const schedule = { action: "schedule", mode: "install", hour: 23 };
      expect(yield* decodeUpdateAction(schedule)).toEqual(schedule);
      yield* Effect.flip(decodeUpdateAction({ ...schedule, hour: 24 }));
      yield* Effect.flip(
        decodeUpdateAction({ action: "check", url: "https://example.org/" }),
      );
      yield* Effect.flip(
        decodeUpdateAction({ action: "install", name: "extra" }),
      );
      yield* Effect.flip(
        decodeUpdateAction({ action: "rollback", path: "/extra" }),
      );
    }),
);

it.effect(
  "a refused store cannot supply state, accept writes or provide a rollback target",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const service = yield* updater(
        { ...settings, untrusted: "refused layout" },
        () => new UpdateRefusal({ message: "no source" }),
        () => new UpdateRefusal({ message: "no installer" }),
      ).pipe(
        Effect.provideService(UpdateStorage, {
          read: () =>
            Effect.sync(() => {
              events.push("read");
              return ReleaseFiles.empty();
            }),
          write: () =>
            Effect.sync(() => {
              events.push("write");
            }),
        }),
      );
      expect(yield* service.startRelease()).toBeNull();
      expect((yield* Effect.flip(service.resolve("installed"))).message).toBe(
        "refused layout",
      );
      expect((yield* Effect.flip(service.recordFloor())).message).toContain(
        "refused layout",
      );
      expect((yield* Effect.flip(service.rollbackTarget())).message).toContain(
        "refused layout",
      );
      expect(events).toEqual([]);
    }),
);

it.effect(
  "both halves of installation reject a bad signature before parsing the manifest",
  () =>
    Effect.gen(function* () {
      const request = {
        manifest: new Uint8Array([255]),
        signature: new Uint8Array([255]),
        trust: { keys: new Map<string, CryptoKey>() },
        builtInRoot: settings.builtIn.root,
        supervisorProtocol: settings.supervisorProtocol,
        staging: "/staging",
      };
      const staged = yield* Effect.flip(
        stageReleaseEffect({
          ...request,
          source: {
            kind: "url",
            base: new URL("https://example.org"),
            origin: "configured",
          },
        }),
      );
      const published = yield* Effect.flip(
        publishReleaseEffect({
          ...request,
          owner: settings.storeOwner,
          releases: settings.releases,
        }),
      );
      expect(staged.message).toContain("not a signature file");
      expect(published.message).toEqual(staged.message);
    }),
);

it.effect(
  "an errored response cannot replace the refusal to open a bundle on disk",
  () =>
    Effect.gen(function* () {
      const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start: (controller) => controller.error("connection lost"),
      });
      const refused = yield* Effect.flip(
        openBundleDownload("edge-101", "/dev/null", body),
      );
      expect(refused.message).toContain("Release edge-101 was not installed");
      expect(refused.cause).toMatchObject({ code: "ENOTDIR" });
    }),
);

it.effect(
  "temporary copy cleanup warns without changing successful or refused publication",
  () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const attempt = "/dev/null/.install-attempt";
      const cleanup = clearInstallAttempt(attempt).pipe(
        Effect.provideService(Console.Console, {
          ...(yield* Console.Console),
          warn: (line: unknown) => warnings.push(String(line)),
        }),
      );
      const refusal = new UpdateRefusal({
        message: "copy failed verification",
      });
      expect(yield* Effect.ensuring(Effect.succeed("edge-101"), cleanup)).toBe(
        "edge-101",
      );
      expect(yield* Effect.flip(Effect.ensuring(refusal, cleanup))).toBe(
        refusal,
      );
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain(attempt);
    }),
);
