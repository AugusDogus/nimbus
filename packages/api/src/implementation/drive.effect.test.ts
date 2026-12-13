import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure, PathError } from "../contracts/drive";
import * as Text from "./text";
import * as Versions from "./versions";
import { Drive, list, resolve } from "./drive";

const host: Drive["Service"] = {
  root: () => "/drive",
  join: (folder, name) => `${folder}/${name}`,
  locate: (relative) =>
    Effect.succeed({ relative, absolute: `/drive/${relative}` }),
  children: () =>
    Effect.succeed(
      [".Nimbus", "private", "open", "bad\\name"].map((name) => ({
        name,
        type: "file" as const,
        mtime: null,
        size: null,
      })),
    ),
  stat: () => Effect.succeed(null),
  statChildren: () => Effect.succeed([]),
};

it.effect(
  "checks only visible, servable children and preserves metadata failures",
  () =>
    Effect.gen(function* () {
      const failure = new DriveFailure({
        operation: "lstat",
        cause: "offline",
      });
      const error = yield* list("", {
        canBrowse: (path) => path !== "private",
      }).pipe(
        Effect.provideService(Drive, {
          ...host,
          statChildren: (_, names) => {
            expect(names).toEqual(["open"]);
            return failure;
          },
        }),
        Effect.flip,
      );
      expect(error).toBe(failure);
    }),
);

it.effect("refuses invalid drive paths before filesystem inspection", () =>
  Effect.gen(function* () {
    const refusal = new PathError({ code: "FORBIDDEN", message: "private" });
    const visited: string[] = [];
    const error = yield* resolve(".nimbus/file").pipe(
      Effect.provideService(Drive, {
        ...host,
        locate: () => refusal,
        stat: (path) => {
          visited.push(path);
          return Effect.succeed(null);
        },
      }),
      Effect.flip,
    );
    expect(error).toBe(refusal);
    expect(visited).toEqual([]);
  }),
);

it.effect(
  "denies a text read as a domain refusal before opening the file",
  () =>
    Effect.gen(function* () {
      const failure = yield* Text.read(
        () => expect.fail("A denied file must not be opened"),
        { can: () => false },
        "private.txt",
        { offset: 0, maxBytes: 10 },
      ).pipe(Effect.provideService(Drive, host), Effect.flip);
      expect(failure).toMatchObject({
        _tag: "DriveRefusal",
        code: "FORBIDDEN",
        message:
          "You need read permission for this item. Ask its owner for access.",
      });
    }),
);

it.effect(
  "authorizes the normalized path before looking up file details or history",
  () =>
    Effect.gen(function* () {
      const access = {
        can: (path: string) => path !== "private.txt",
      };
      const failure = yield* Versions.readableFile(
        access,
        "./private.txt",
      ).pipe(
        Effect.provideService(Drive, {
          ...host,
          locate: () => host.locate("private.txt"),
          stat: () => expect.fail("A denied request must not inspect the path"),
        }),
        Effect.flip,
      );
      expect(failure).toMatchObject({
        _tag: "DriveRefusal",
        code: "FORBIDDEN",
      });
    }),
);

it.effect("reports a missing file only after read access is granted", () =>
  Effect.gen(function* () {
    const failure = yield* Versions.readableFile(
      { can: () => true },
      "missing.txt",
    ).pipe(Effect.provideService(Drive, host), Effect.flip);
    expect(failure).toMatchObject({ _tag: "DriveRefusal", code: "NOT_FOUND" });
  }),
);
