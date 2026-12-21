import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { book, progress, update, Reading } from "./reading";

it.effect(
  "binds a reading position to one account and book version, and refuses other files",
  () =>
    Effect.gen(function* () {
      const stats = { size: 12, mtimeMs: 5 };
      expect(yield* book({ relative: "a.epub", stats }, "alice")).toEqual({
        path: "a.epub",
        userId: "alice",
        version: "12:5",
      });
      const denied = yield* Effect.flip(
        book({ relative: "a.m4b", stats }, "alice"),
      );
      expect(denied.code).toBe("BAD_REQUEST");
    }),
);

it.effect(
  "starts a replaced book from the beginning and never overwrites it",
  () =>
    Effect.gen(function* () {
      const item = { path: "a.epub", version: "12:5", userId: "alice" };
      const replacement = { ...item, version: "20:9" };
      const input = {
        ...item,
        revision: 2,
        location: "epubcfi(/6/2!/4)",
        fraction: 0.5,
        chapter: null,
      };
      const store = Reading.of({
        read: () => Effect.succeed({ ...input, fileId: 1 }),
        write: () =>
          expect.fail("A stale reader must not overwrite a replacement"),
      });
      expect(
        yield* progress(item).pipe(Effect.provideService(Reading, store)),
      ).toEqual({
        version: "12:5",
        revision: 2,
        location: "epubcfi(/6/2!/4)",
        fraction: 0.5,
        chapter: null,
      });
      expect(
        yield* progress(replacement).pipe(
          Effect.provideService(Reading, store),
        ),
      ).toEqual({
        version: "20:9",
        revision: 2,
        location: null,
        fraction: 0,
        chapter: null,
      });
      expect(
        yield* update(replacement, input).pipe(
          Effect.provideService(Reading, store),
        ),
      ).toBeNull();
    }),
);
