import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Drive } from "@nimbus/api/drive-runtime";
import { readableItem } from "./file-panel";

it.effect(
  "authorizes the normalized panel path before inspecting the filesystem",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const drive = Drive.of({
        root: () => "/files",
        locate: () =>
          Effect.succeed({ relative: "private", absolute: "/files/private" }),
        stat: () => expect.fail("A denied path must not reach the filesystem"),
        join: (folder, name) => folder + "/" + name,
        children: () => Effect.succeed([]),
        statChildren: () => Effect.succeed([]),
      });
      const denial = yield* readableItem(
        {
          can: (path, permission) => {
            calls.push(path, permission);
            return false;
          },
        },
        "private/",
      ).pipe(Effect.provideService(Drive, drive), Effect.flip);
      expect(denial).toMatchObject({ _tag: "DriveRefusal", code: "FORBIDDEN" });
      expect(calls).toEqual(["private", "read"]);
    }),
);
