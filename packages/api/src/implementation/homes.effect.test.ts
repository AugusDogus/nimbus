import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Drive } from "./drive";
import { exposedBy, protection, protectionWithin } from "./home-paths";
import { HomeFolders, prepare } from "./homes";

it.effect(
  "protects prior homes and counts exposure across equivalent spellings",
  () =>
    Effect.gen(function* () {
      const store = {
        listHomes: async () => [{ userId: "a", path: "team/users/a" }],
        listHomeContainers: async () => ["team/users"],
      };
      const fixed = yield* protection(store);
      expect(fixed("TEAM/Uſers")).toBe(true);
      expect(fixed("team/users/a/file")).toBe(false);
      expect(yield* exposedBy(store, "team")).toEqual({
        containers: ["team/users", "team/new"],
        homes: 1,
      });
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ NIMBUS_HOMES_PATH: "team/new" }),
        ),
      ),
    ),
);

it.effect(
  "protects the same names within a folder as by their whole path",
  () =>
    Effect.gen(function* () {
      const store = {
        listHomes: async () => [],
        listHomeContainers: async () => ["Team/Pe\u0301ople", "archive"],
      };
      const fixed = yield* protection(store);
      const names = [
        "TEAM",
        "Team\uff0fP\u00e9ople",
        "PE\u0301OPLE",
        "People",
        "archive",
        "notes",
      ];
      const found: string[] = [];
      for (const folder of ["", "team", "Team/P\u00e9ople", "photos"]) {
        const within = yield* protectionWithin(store, folder);
        for (const name of names) {
          const path = folder ? `${folder}/${name}` : name;
          expect({ path, fixed: within(name) }).toEqual({
            path,
            fixed: fixed(path),
          });
          if (within(name)) found.push(path);
        }
      }
      expect(found).toEqual([
        "TEAM",
        "Team\uff0fP\u00e9ople",
        "archive",
        "team/PE\u0301OPLE",
      ]);
    }),
);

it.effect(
  "removes only the new container if recording it fails and preserves the cause",
  () =>
    Effect.gen(function* () {
      const changes: string[] = [];
      const host = Layer.succeed(HomeFolders, {
        names: () => Effect.succeed([]),
        ensure: () => Effect.void,
        create: (path) =>
          Effect.sync(() => {
            changes.push("create " + path);
            return true;
          }),
        existingEntry: () => Effect.succeed(null),
        removeEmpty: (path) =>
          Effect.sync(() => {
            changes.push("remove " + path);
          }),
      });
      const drive = Layer.succeed(Drive, {
        children: () => Effect.succeed([]),
        statChildren: () => Effect.succeed([]),
        stat: () => Effect.succeed(null),
        locate: (relative) =>
          Effect.succeed({ relative, absolute: "/drive/" + relative }),
        root: () => "/drive",
        join: (parent, child) => parent + "/" + child,
      });
      const failure = yield* prepare(
        {
          listHomeContainers: async () => [],
          sharedPaths: async () => ({
            grants: [],
            links: [],
            bookmarks: [],
            fileRequests: [],
            libraryFolders: [],
          }),
          hasRecordsNear: async () => false,
          claimVacant: async () => undefined,
          caseVariants: async () => [],
          addHomeContainer: () => {
            const save = Promise.withResolvers<void>();
            save.reject("database offline");
            return save.promise;
          },
        },
        "team/users",
      ).pipe(Effect.provide(Layer.merge(host, drive)), Effect.flip);
      expect(failure.cause).toBe("database offline");
      expect(changes).toEqual([
        "create /drive/team",
        "create /drive/team/users",
        "remove /drive/team/users",
      ]);
    }),
);
