import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ReadingUpdate } from "../contracts/reading";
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
      for (const relative of ["a.mobi", "a.AZW3"])
        expect(yield* book({ relative, stats }, "alice")).toMatchObject({
          path: relative,
        });
      for (const relative of ["a.m4b", "a.azw"]) {
        const denied = yield* Effect.flip(book({ relative, stats }, "alice"));
        expect(denied.code).toBe("BAD_REQUEST");
      }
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

const decodeUpdate = Schema.decodeEffect(ReadingUpdate);

it.effect("saves only locations that are EPUB CFIs", () =>
  Effect.gen(function* () {
    const saved = (location: string) =>
      Effect.isSuccess(
        decodeUpdate({
          path: "a.epub",
          version: "12:5",
          revision: 0,
          location,
          fraction: 0.5,
          chapter: null,
        }),
      );
    expect(yield* saved("epubcfi(/6/2!/4)")).toBe(true);
    expect(yield* saved("epubcfi(/6/4[ch^(1^)]!/4/2,/1:0,/1:12)")).toBe(true);
    for (const location of [
      "",
      "not a place",
      "https://example.test/",
      "epubcfi()",
      "epubcfi(/6/2!/4)\nsecond line",
    ])
      expect(yield* saved(location)).toBe(false);
  }),
);
