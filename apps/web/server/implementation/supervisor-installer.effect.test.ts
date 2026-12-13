import * as Latch from "effect/Latch";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { requestClock } from "../testing/request-clock";
import {
  type InstallerRequest,
  decodeInstallerAnswer,
  decodeInstallerRequest,
} from "../contracts/supervisor";
import { UpdateRefusal } from "../contracts/updates";
import {
  InstallerHost,
  makeInstaller,
  stopUpdateUser,
} from "./supervisor-installer";

const request = {
  source: "https://example.test/",
  releases: "/releases",
  manifest: "",
  signature: "",
};

it.effect("rejects malformed installer input and oversized answers", () =>
  Effect.gen(function* () {
    expect(
      yield* Effect.isFailure(
        decodeInstallerRequest('{"kind":"clean","staging":"relative"}'),
      ),
    ).toBe(true);
    expect(
      yield* Effect.isFailure(
        decodeInstallerAnswer(
          `{"ok":true,"manifest":"","signature":"${"a".repeat(8196)}"}`,
        ),
      ),
    ).toBe(true);
    expect(
      yield* decodeInstallerAnswer(
        '{"ok":true,"manifest":"YQ==","signature":"Yg=="}',
      ),
    ).toEqual({ ok: true, manifest: "YQ==", signature: "Yg==" });
  }),
);

it.effect(
  "rechecks the update user before publication and cleans up after publication fails",
  () =>
    Effect.gen(function* () {
      const steps: string[] = [];
      const layer = Layer.succeed(InstallerHost, {
        staging: "/staging",
        trust: Effect.succeed({ keys: new Map() }),
        processes: {
          list: Effect.sync(() => {
            steps.push("list");
            return [];
          }),
          kill: Effect.die("no processes should need killing"),
        },
        execute: ({ kind }) =>
          Effect.sync(() => {
            steps.push(kind);
            return { ok: true, name: "next" } as const;
          }),
        publish: () =>
          Effect.sync(() => void steps.push("publish")).pipe(
            Effect.andThen(new UpdateRefusal({ message: "refused" })),
          ),
        log: () => undefined,
      });
      const installer = yield* makeInstaller().pipe(Effect.provide(layer));
      expect(
        (yield* Effect.flip(installer.runInstaller(request))).message,
      ).toBe("refused");
      expect(steps).toEqual([
        "stage",
        "list",
        "list",
        "publish",
        "clean",
        "list",
      ]);
    }),
);

it.effect(
  "fails closed when the update user still has processes after ten passes",
  () =>
    Effect.gen(function* () {
      let attempts = 0;
      const clock = requestClock();
      const running = yield* clock.fork(
        stopUpdateUser({
          list: Effect.succeed([42]),
          kill: Effect.sync(() => {
            attempts++;
            clock.dispatched();
          }),
        }).pipe(Effect.flip),
      );
      yield* clock.advance(1000);
      const failure = yield* Fiber.join(running);
      expect(failure.message).toContain("42");
      expect(attempts).toBe(10);
    }),
);

it.effect(
  "keeps the staging refusal if removal also fails and never publishes",
  () =>
    Effect.gen(function* () {
      const steps: string[] = [];
      const layer = Layer.succeed(InstallerHost, {
        staging: "/staging",
        trust: Effect.succeed({ keys: new Map() }),
        processes: null,
        execute: ({ kind }) =>
          Effect.sync(() => void steps.push(kind)).pipe(
            Effect.andThen(new UpdateRefusal({ message: kind })),
          ),
        publish: () => Effect.die("must not publish"),
        log: (line) => void steps.push(line),
      });
      const installer = yield* makeInstaller().pipe(Effect.provide(layer));
      const refusal = yield* Effect.flip(installer.runInstaller(request));
      expect(refusal.message).toBe("stage");
      expect(steps).toEqual([
        "stage",
        "clean",
        "could not remove the staged release: clean",
      ]);
    }),
);

it.effect(
  "holds manifest checks until staging, publication and update-user cleanup finish",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const staged = yield* Latch.make();
      const steps: string[] = [];
      const installer = yield* makeInstaller().pipe(
        Effect.provideService(InstallerHost, {
          staging: "/staging",
          trust: Effect.succeed({ keys: new Map() }),
          processes: {
            list: Effect.succeed([]),
            kill: Effect.die("no processes left"),
          },
          execute: Effect.fn("InstallerTest.execute")(function* ({
            kind,
          }: InstallerRequest) {
            steps.push(kind);
            if (kind === "stage") {
              clock.dispatched();
              yield* staged.await;
            }
            return { ok: true, manifest: "YQ==", signature: "Yg==" } as const;
          }),
          publish: () =>
            Effect.sync(() => {
              steps.push("publish");
              return "next";
            }),
          log: () => undefined,
        }),
      );
      const installing = yield* clock.fork(installer.runInstaller(request));
      const checking = yield* clock.fork(
        Effect.andThen(
          Effect.sync(clock.dispatched),
          installer.fetchManifest({
            kind: "url",
            base: new URL(request.source),
            origin: "configured",
          }),
        ),
      );
      yield* staged.open;
      yield* Fiber.join(installing);
      yield* Fiber.join(checking);
      expect(steps).toEqual(["stage", "publish", "clean", "fetch"]);
    }),
);
