import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DriveFailure, PathError } from "../contracts/drive";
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
