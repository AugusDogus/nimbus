import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { EditorStaging, withEdit } from "./editor-save";

function staging(
  events: string[],
  afterWrite: Effect.Effect<void, DriveFailure> = Effect.void,
) {
  const event = (name: string) =>
    Effect.sync(() => {
      events.push(name);
    });
  const host = EditorStaging.of({
    open: Effect.succeed({
      staged: {
        path: "draft.edit",
        discard: async () => {
          events.push("discard");
        },
      },
      write: (bytes) =>
        event(`write:${bytes.join(",")}`).pipe(Effect.andThen(afterWrite)),
      sync: event("sync"),
      close: event("close"),
    }),
  });
  return (body: ReadableStream<Uint8Array>) =>
    withEdit(body, 3, ({ path }) => event(`publish:${path}`)).pipe(
      Effect.provideService(EditorStaging, host),
    );
}

it.effect(
  "accepts the exact byte limit, syncing and closing before publication",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2));
          controller.enqueue(Uint8Array.of(3));
          controller.close();
        },
      });
      yield* staging(events)(body);
      expect(events).toEqual([
        "write:1,2",
        "write:3",
        "sync",
        "close",
        "publish:draft.edit",
        "discard",
      ]);
      expect(body.locked).toBe(false);
    }),
);

it.effect("cancels an over-limit edit before writing the offending chunk", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
      },
      cancel() {
        events.push("cancel");
      },
    });
    const failure = yield* staging(events)(body).pipe(Effect.flip);
    expect(failure).toMatchObject({ _tag: "EditTooLarge", maxBytes: 3 });
    expect(events).toEqual(["write:1,2", "cancel", "close", "discard"]);
    expect(body.locked).toBe(false);
  }),
);

it.effect("discards an interrupted edit and releases the request body", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const writing = yield* Deferred.make<void>();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
      },
      cancel() {
        events.push("cancel");
      },
    });
    const save = staging(
      events,
      Deferred.succeed(writing, undefined).pipe(Effect.asVoid),
    );
    const fiber = yield* save(body).pipe(Effect.forkScoped);
    yield* Deferred.await(writing);
    yield* Fiber.interrupt(fiber);
    expect(events).toEqual(["write:1", "cancel", "close", "discard"]);
    expect(body.locked).toBe(false);
  }),
);

it.effect("preserves a failed staged write and does not publish it", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const failure = new DriveFailure({
      operation: "write",
      cause: "out of space",
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.close();
      },
    });
    expect(yield* staging(events, failure)(body).pipe(Effect.flip)).toBe(
      failure,
    );
    expect(events).toEqual(["write:1", "close", "discard"]);
  }),
);
