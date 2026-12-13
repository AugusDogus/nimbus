import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { fileListRequest } from "../../lib/file-list-request";
import { load, PageReader } from "./page-bootstrap";

const user = { id: "sam", name: "Sam", email: "sam@example.test" };
const session = { user, impersonatedBy: null };
const failure = new DriveFailure({ operation: "read page", cause: "offline" });
const reader: PageReader["Service"] = {
  read: () =>
    Effect.succeed({
      session,
      prefs: Effect.succeed({
        view: "list",
        sortField: "size",
        sortDirection: "asc",
        groupLists: true,
        listGrouping: {},
      }),
      icons: Effect.succeed({ id: "theme", manifest: "/icons/manifest.json" }),
      me: Effect.succeed({
        ...user,
        banned: false,
        role: "user",
        isAdmin: false,
        home: "users/sam",
        top: "",
      }),
      folders: () => failure,
    }),
};
const page = (path: string) =>
  load(new Request("https://files.example" + path), "files");

it.effect(
  "keeps a failed placeholder listing private and preloads the browser's authorized request",
  () =>
    Effect.gen(function* () {
      const result = yield* page("/browse/a%20b/sub").pipe(
        Effect.provideService(PageReader, reader),
      );
      expect(result).toMatchObject({
        kind: "page",
        folder: "both",
        requests: [
          fileListRequest("a b/sub", true),
          "/icons/folder-icons?path=a%20b%2Fsub",
        ],
      });
    }),
);
it.effect(
  "preserves session lookup failures and skips session reads for public pages",
  () =>
    Effect.gen(function* () {
      const unavailable = PageReader.of({ read: () => failure });
      const failed = yield* page("/home").pipe(
        Effect.provideService(PageReader, unavailable),
        Effect.flip,
      );
      expect(failed).toBe(failure);
      const result = yield* load(
        new Request("https://files.example/"),
        "public",
      ).pipe(Effect.provideService(PageReader, unavailable));
      expect(result).toEqual({
        kind: "page",
        data: {},
        requests: [],
        folder: null,
      });
    }),
);
it.effect("keeps the destination when sign-in is required", () =>
  Effect.gen(function* () {
    const guest = PageReader.of({
      read: () =>
        Effect.succeed({
          session: undefined,
          prefs: failure,
          me: failure,
          icons: failure,
          folders: () => failure,
        }),
    });
    const result = yield* page("/browse/docs?sort=name").pipe(
      Effect.provideService(PageReader, guest),
    );
    expect(result).toEqual({
      kind: "redirect",
      location: "/login?callbackURL=%2Fbrowse%2Fdocs%3Fsort%3Dname",
    });
  }),
);
