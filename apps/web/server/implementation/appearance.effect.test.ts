import { directoryFor, folderIcons, IconFiles } from "./folder-icons";
import { FileListing } from "@nimbus/api/file-listing";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeImportGate } from "./appearance";
import { download, Registry, search } from "./open-vsx";

const registry: Registry["Service"] = {
  path: (...parts) =>
    Effect.succeed(new URL(parts.join("/"), "https://registry.example/")),
  request: () => Effect.succeed(new Uint8Array([1])),
  sha256: () => "wrong",
};

it.effect("discards an extension whose pinned checksum fails", () =>
  Effect.gen(function* () {
    const refusal = yield* Effect.flip(
      download("example", "icons", {
        limit: 512,
        pinned: { version: "1", sha256: "expected" },
      }),
    );
    expect(refusal.message).toContain("does not match the checksum");
  }).pipe(Effect.provideService(Registry, registry)),
);

it.effect(
  "only lists valid manifest contributions and preserves registry order",
  () =>
    Effect.gen(function* () {
      const results = yield* search("icons");
      expect(results.map((entry) => entry.name)).toEqual(["one", "three"]);
    }).pipe(
      Effect.provideService(Registry, {
        ...registry,
        request: (url) =>
          Effect.succeed(
            new TextEncoder().encode(
              JSON.stringify(
                url.pathname === "/-/search"
                  ? {
                      extensions: ["one", "two", "three"].map((name) => ({
                        name,
                        namespace: "example",
                        version: "1",
                      })),
                    }
                  : {
                      contributes: {
                        iconThemes: url.pathname.includes("/two/") ? [] : [{}],
                      },
                    },
              ),
            ),
          ),
      }),
    ),
);

it.effect("releases account and server import slots after failures", () =>
  Effect.gen(function* () {
    const gate = makeImportGate();
    const busy = Effect.die("a throttled import must never start");
    yield* gate(
      "one",
      Effect.gen(function* () {
        expect((yield* Effect.flip(gate("one", busy))).message).toContain(
          "still importing",
        );
        const failure = yield* Effect.flip(
          gate(
            "two",
            Effect.gen(function* () {
              expect(
                (yield* Effect.flip(gate("three", busy))).message,
              ).toContain("still importing");
              return yield* Effect.fail("offline");
            }),
          ),
        );
        expect(failure).toBe("offline");
        expect(yield* gate("three", Effect.succeed("ready"))).toBe("ready");
      }),
    );
    expect(yield* gate("one", Effect.succeed("ready"))).toBe("ready");
  }),
);

it.effect(
  "refuses unauthenticated and invalid file requests before icon lookup",
  () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(directoryFor(undefined, "theme", "private")),
      ).toMatchObject({ status: 401 });
      expect(
        yield* Effect.flip(directoryFor("account", "theme", "private")),
      ).toMatchObject({ status: 404 });
    }).pipe(
      Effect.provideService(IconFiles, {
        directory: () => Effect.die("unexpected directory lookup"),
        served: () => false,
        manifest: () => Effect.die("unexpected manifest lookup"),
        read: () => Effect.die("unexpected icon read"),
      }),
    ),
);

it.effect(
  "reads an icon once for both schemes and multiple folder entries",
  () =>
    Effect.gen(function* () {
      const names: string[] = [];
      const listing = FileListing.encode(
        "",
        ["one", "two"].map((name) => ({
          name,
          type: "dir" as const,
          mtime: null,
          size: null,
          permission: "read" as const,
          fixed: false,
        })),
        false,
      );
      const result = yield* folderIcons(
        "account",
        "theme",
        Effect.succeed(listing),
      ).pipe(
        Effect.provideService(IconFiles, {
          directory: () => Effect.succeed("directory"),
          served: () => true,
          manifest: () =>
            Effect.succeed({
              version: 1,
              icons: ["folder.svg"],
              base: {
                folder: 0,
                fileNames: {},
                fileExtensions: {},
                languageIds: {},
                folderNames: {},
              },
            }),
          read: (_, name) =>
            Effect.sync(() => {
              names.push(name);
              return "icon";
            }),
        }),
      );
      expect(names).toEqual(["folder.svg"]);
      expect(result.entries).toEqual({ "d/one": [0, 0], "d/two": [0, 0] });
    }),
);
