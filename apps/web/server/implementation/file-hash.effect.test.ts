import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requestClock } from "../testing/request-clock";
import {
  FileHashThread,
  type FileHashPort,
  type FileHashOutbound,
} from "../file-hash-thread";

it.effect(
  "holds the descriptor after interruption until the checksum thread acknowledges cancellation",
  () =>
    Effect.gen(function* () {
      const clock = requestClock();
      const sent: string[] = [];
      const port: FileHashPort = {
        postMessage(message) {
          sent.push(message.type);
          clock.dispatched();
        },
        terminate() {},
        onerror: null,
        onmessage: null,
      };
      const thread = FileHashThread.start(() => port);
      const signal = yield* Effect.abortSignal;
      const events: string[] = [];
      const hash = yield* clock.fork(
        thread
          .hashEffect(3, signal)
          .pipe(Effect.ensuring(Effect.sync(() => events.push("released")))),
      );
      const stopping = yield* clock.fork(Fiber.interrupt(hash));
      expect(sent).toEqual(["hash", "cancel"]);
      expect(events).toEqual([]);
      const reply: FileHashOutbound = { type: "stopped", id: 1 };
      port.onmessage?.(new MessageEvent("message", { data: reply }));
      yield* Fiber.join(stopping);
      expect(events).toEqual(["released"]);
    }),
);
