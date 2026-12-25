import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { accessFor } from "../access";
import { DriveFailure } from "../contracts/drive";
import type { QueuedFileEvent } from "../contracts/file-events";
import { fromWatcher, type FileEventListener } from "./file-event-stream";
import { Drive } from "./drive";
import { prepare } from "./file-transfers";
import { makeFileUpdates, SESSION_RECHECK_MS } from "./file-updates";
import { destination } from "./folders";

const reader = accessFor(
  {
    id: "reader",
    name: "Reader",
    role: "user",
    banned: false,
    email: "reader@example.test",
  },
  [],
);

const drive: Drive["Service"] = {
  root: () => "/drive",
  join: (directory, name) => `${directory}/${name}`,
  locate: (path) => {
    const relative = path.replace(/^\.\//, "");
    return Effect.succeed({ relative, absolute: `/drive/${relative}` });
  },
  stat: () => expect.fail("An unauthorized path must not be inspected"),
  statChildren: () => Effect.succeed([]),
  children: () => Effect.succeed([]),
};

it.effect(
  "refuses hidden destinations and unauthorized copies without inspecting either path",
  () =>
    Effect.gen(function* () {
      const refused = yield* destination(reader, "./secret").pipe(
        Effect.provideService(Drive, drive),
        Effect.flip,
      );
      expect(refused).toMatchObject({
        _tag: "DriveRefusal",
        code: "FORBIDDEN",
      });
      const checks: string[] = [];
      const copy = yield* prepare(
        {
          can: (path, permission) => {
            checks.push(`${permission} ${path}`);
            return permission === "read";
          },
        },
        "copy",
        { sourcePath: "./source", destinationPath: "./private" },
      ).pipe(Effect.provideService(Drive, drive), Effect.flip);
      expect(copy).toMatchObject({ _tag: "DriveRefusal", code: "FORBIDDEN" });
      expect(checks).toEqual(["read source", "write private"]);
    }),
);

it.effect("resolves both move paths before checking write permission", () =>
  Effect.gen(function* () {
    const checked: string[] = [];
    const refused = yield* prepare(
      {
        can: (path, permission) => {
          checked.push(`${permission} ${path}`);
          return false;
        },
      },
      "move",
      { sourcePath: "./source", destinationPath: "./private" },
    ).pipe(
      Effect.provideService(Drive, {
        ...drive,
        stat: (path) => {
          checked.push(path);
          return Effect.succeed(null);
        },
      }),
      Effect.flip,
    );
    expect(refused).toMatchObject({ code: "FORBIDDEN" });
    expect(checked).toEqual([
      "/drive/source",
      "/drive/private",
      "write source",
    ]);
  }),
);

const change = (path: string) =>
  ({ kind: "event", event: { path, event: "change", ts: 0 } }) as const;
const overflow = { kind: "overflow" } as const;
const store = {
  accessEpoch: async () => 0,
  getUser: async () => reader.user,
  grantsForUser: async () => [],
};

it.effect(
  "drops filtered changes before reading grants and shares the event epoch across subscribers",
  () =>
    Effect.gen(function* () {
      let epochs = 0;
      const accounts = { ...store, accessEpoch: async () => ++epochs };
      const events = Stream.fromIterable<QueuedFileEvent>([
        change("outside"),
        change("docs/nested/item"),
        change("docs/.nimbus"),
        change("docs/hidden"),
        overflow,
      ]);
      const updates = makeFileUpdates();
      const listen = updates(
        accounts,
        reader.user.id,
        "docs",
        Effect.succeed(true),
        events,
      ).pipe(
        Stream.runCollect,
        Effect.provideService(Drive, {
          ...drive,
          stat: (absolute) => {
            expect(absolute).toBe("/drive/docs");
            return Effect.succeed(null);
          },
        }),
        Effect.provide(Path.layer),
      );
      expect(yield* listen).toEqual([{ kind: "resync", ts: 0 }]);
      expect(yield* listen).toEqual([{ kind: "resync", ts: 0 }]);
      expect(epochs).toBe(1);
    }),
);

it.effect(
  "reports a change under a folder whose name starts with two dots, and none outside the drive",
  () =>
    Effect.gen(function* () {
      const admin = {
        ...store,
        getUser: async () => ({ ...reader.user, role: "admin" as const }),
      };
      const events = Stream.fromIterable<QueuedFileEvent>([
        change("../outside"),
        change("..photos"),
      ]);
      const updates = yield* makeFileUpdates()(
        admin,
        reader.user.id,
        "",
        Effect.succeed(true),
        events,
      ).pipe(
        Stream.runCollect,
        Effect.provideService(Drive, {
          ...drive,
          stat: () => Effect.succeed(null),
        }),
        Effect.provide(Path.layer),
      );
      expect(updates).toMatchObject([{ kind: "delta", path: "..photos" }]);
    }),
);

const afterSessionInterval = (event: QueuedFileEvent) =>
  Stream.fromEffect(
    TestClock.testClockWith((clock) =>
      clock.adjust(SESSION_RECHECK_MS).pipe(Effect.as(event)),
    ),
  );

it.effect("ends the stream on sign-out before sending a reload notice", () =>
  Effect.gen(function* () {
    const updates = makeFileUpdates();
    const events = afterSessionInterval(overflow);
    const listen = updates(
      store,
      reader.user.id,
      "",
      Effect.succeed(false),
      events,
    ).pipe(
      Stream.runCollect,
      Effect.provideService(Drive, drive),
      Effect.provide(Path.layer),
    );
    expect(yield* listen).toEqual([]);
  }),
);

it.effect("preserves a failed session check on a live stream", () =>
  Effect.gen(function* () {
    const updates = makeFileUpdates();
    const failure = new DriveFailure({
      operation: "read session",
      cause: "offline",
    });
    const events = afterSessionInterval(change("item"));
    const error = yield* updates(
      store,
      reader.user.id,
      "",
      failure,
      events,
    ).pipe(
      Stream.runCollect,
      Effect.provideService(Drive, drive),
      Effect.provide(Path.layer),
      Effect.flip,
    );
    expect(error).toBe(failure);
  }),
);

it.effect(
  "collapses a watcher burst, resumes, and releases the subscription on early return",
  () =>
    Effect.gen(function* () {
      const listeners = new Set<FileEventListener>();
      const events = fromWatcher(
        (publish) => {
          listeners.add(publish);
          publish(change("a").event);
          publish(change("b").event);
          publish(change("c").event);
          return () => listeners.delete(publish);
        },
        AbortSignal.any([]),
        1,
      );
      const received = yield* events.pipe(
        Stream.take(2),
        Stream.tap(() =>
          Effect.sync(() => {
            for (const publish of listeners) publish(change("d").event);
          }),
        ),
        Stream.runCollect,
      );
      expect(received).toEqual([overflow, change("d")]);
      expect(listeners.size).toBe(0);
    }),
);

it.effect(
  "discards buffered events and releases the listener when already cancelled",
  () =>
    Effect.gen(function* () {
      let released = 0;
      const events = fromWatcher(
        (publish) => {
          publish(change("not-delivered").event);
          return () => {
            released++;
          };
        },
        AbortSignal.abort(),
        1,
      );
      expect(yield* Stream.runCollect(events)).toEqual([]);
      expect(released).toBe(1);
    }),
);
