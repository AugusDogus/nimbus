import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { accessFor } from "../access";
import * as Contract from "../contracts/catalog";
import { DriveFailure } from "../contracts/drive";
import { SearchFailure } from "../contracts/search";
import * as Catalog from "./catalog";
import { Drive } from "./drive";
import * as Search from "./search";

const reader = accessFor(
  {
    id: "reader",
    name: "Reader",
    role: "user",
    banned: false,
    email: "reader@example.com",
  },
  [
    {
      id: "shared",
      subject: { type: "user", id: "reader" },
      path: "shared",
      permission: "read",
    },
  ],
);

const drive: Drive["Service"] = {
  root: () => "/drive",
  join: (folder, name) => folder + "/" + name,
  locate: (relative) =>
    Effect.succeed({ relative, absolute: "/drive/" + relative }),
  stat: () => Effect.succeed(null),
  children: () => Effect.succeed([]),
  statChildren: () => Effect.succeed([]),
};

const decodeSearch = Schema.decodeUnknownEffect(Contract.Search);
const decodeText = Schema.decodeUnknownEffect(Contract.Text);

it.effect(
  "keeps trailing whitespace for full-text searches and trims names",
  () =>
    Effect.gen(function* () {
      expect(yield* decodeText({ query: "notes " })).toEqual({
        query: "notes ",
        path: "",
        limit: 50,
        offset: 0,
      });
      expect(yield* decodeSearch({ query: "notes " })).toEqual({
        query: "notes",
        path: "",
        depth: "full",
        limit: 50,
      });
      expect(yield* Effect.isFailure(decodeText({ query: "  " }))).toBe(true);
      expect(
        yield* Effect.isFailure(decodeSearch({ query: "notes", limit: 201 })),
      ).toBe(true);
    }),
);

it.effect("hides an unshared normalized root without a filesystem lookup", () =>
  Effect.gen(function* () {
    const host = Layer.succeed(Drive, {
      ...drive,
      locate: () => expect.fail("A hidden root must not be inspected"),
    });
    const target = yield* Catalog.root(reader, "shared/../hidden/").pipe(
      Effect.provide(Layer.merge(host, Path.layer)),
    );
    expect(target).toBeNull();
  }),
);

it.effect(
  "checks grants before disk and omits vanished content hits from snippet requests",
  () =>
    Effect.gen(function* () {
      const visited: string[] = [];
      const index = Layer.succeed(Search.Contents, {
        search: () =>
          Effect.succeed({
            hits: [
              { path: "private/notes", id: 1, match: { type: "words" } },
              { path: "shared/gone", id: 2, match: { type: "words" } },
            ],
            total: 3,
            complete: false,
            ranking: "words",
          }),
        snippets: (_, hits) => {
          expect(hits).toEqual([]);
          return Effect.succeed([]);
        },
      });
      const host = Layer.succeed(Drive, {
        ...drive,
        locate: (path) => {
          visited.push(path);
          return drive.locate(path);
        },
      });
      const result = yield* Search.content(reader, "", "notes", {
        limit: 2,
        offset: 0,
      }).pipe(Effect.provide(Layer.merge(index, host)));
      expect(visited).toEqual(["shared/gone"]);
      expect(result).toEqual({
        entries: [],
        total: 3,
        more: true,
        complete: false,
        ranking: "words",
      });
    }),
);

it.effect(
  "retains a worker refusal and limits destinations to write grants",
  () =>
    Effect.gen(function* () {
      const busy = new SearchFailure({
        code: "TOO_MANY_REQUESTS",
        message: "busy",
      });
      const index = Layer.succeed(Search.Names, {
        usage: Effect.succeed(0),
        search: (request, caller) => {
          expect(caller.caller).toBe(reader.user.id);
          expect(request.scope).toEqual({ type: "grants", paths: [] });
          expect(request.only).toBe("folders");
          return busy;
        },
      });
      const failure = yield* Search.entries(reader, "", "notes", 10, {
        find: "destinations",
      }).pipe(
        Effect.provide(Layer.merge(index, Layer.succeed(Drive, drive))),
        Effect.flip,
      );
      expect(failure).toBe(busy);
    }),
);

it.effect(
  "propagates unexpected stat failures instead of treating them as missing hits",
  () =>
    Effect.gen(function* () {
      const failure = new DriveFailure({
        operation: "lstat",
        cause: "host stopped",
      });
      const host = Layer.succeed(Drive, { ...drive, stat: () => failure });
      const index = Layer.succeed(Search.Contents, {
        search: () =>
          Effect.succeed({
            hits: [{ path: "shared/test", id: 1, match: { type: "words" } }],
            total: 1,
            complete: true,
            ranking: "words",
          }),
        snippets: () =>
          expect.fail("A failed lookup must not request snippets"),
      });
      const error = yield* Search.content(reader, "", "notes", {
        limit: 2,
        offset: 0,
      }).pipe(Effect.provide(Layer.merge(index, host)), Effect.flip);
      expect(error).toBe(failure);
    }),
);
