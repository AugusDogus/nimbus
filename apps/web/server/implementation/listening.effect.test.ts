import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { book, progress, update, Listening } from "./listening";

it.effect(
  "binds listening to one account and audio version, and refuses other files",
  () =>
    Effect.gen(function* () {
      const stats = { size: 12, mtimeMs: 5 };
      expect(yield* book({ relative: "a.m4b", stats }, "alice")).toEqual({
        path: "a.m4b",
        userId: "alice",
        version: "12:5",
      });
      const denied = yield* Effect.flip(
        book({ relative: "a.pdf", stats }, "alice"),
      );
      expect(denied.code).toBe("BAD_REQUEST");
    }),
);

it.effect(
  "rejects malformed bookmarks but lets a replacement start a fresh timeline",
  () =>
    Effect.gen(function* () {
      const item = { path: "song.wav", version: "12:5", userId: "alice" };
      const replacement = { ...item, version: "20:9" };
      const input = {
        ...item,
        revision: 2,
        positionMs: 25,
        speed: 125,
        bookmarks: [10],
      };
      const store = Listening.of({
        read: () => Effect.succeed({ ...input, fileId: 1, bookmarks: "[-1]" }),
        write: () =>
          expect.fail("A stale reader must not overwrite a replacement"),
      });
      const invalid = yield* progress(item).pipe(
        Effect.provideService(Listening, store),
        Effect.flip,
      );
      expect(invalid.operation).toBe("decode listening bookmarks");
      const reset = yield* progress(replacement).pipe(
        Effect.provideService(Listening, store),
      );
      expect(reset).toEqual({
        version: "20:9",
        revision: 2,
        positionMs: 0,
        speed: 100,
        bookmarks: [],
      });
      expect(
        yield* update(replacement, input).pipe(
          Effect.provideService(Listening, store),
        ),
      ).toBeNull();
    }),
);
