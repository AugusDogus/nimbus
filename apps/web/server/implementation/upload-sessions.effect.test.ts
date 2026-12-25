import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Upload } from "@tus/server";
import { accessFor } from "@nimbus/api/access";
import { DriveFailure, driveLayer } from "@nimbus/api/drive-runtime";
import { Links } from "./links";
import { RequestUploads, reserved, resume, stored } from "./upload-sessions";
import { make } from "./upload-finisher";

const id = "0123456789abcdef0123456789abcdef";
const user = accessFor(
  {
    id: "user",
    name: "Sam",
    email: "sam@example.test",
    role: "admin",
    banned: false,
  },
  [],
);

it.effect(
  "treats null folder metadata as absent and rejects a foreign upload before resolving its target",
  () =>
    Effect.gen(function* () {
      expect(
        yield* stored({
          owner: "user",
          filename: "a",
          targetPath: null,
          folder: null,
        }),
      ).toMatchObject({
        targetPath: "",
        folder: "",
        conflict: "keep-both",
      });
      const failure = yield* resume(
        {
          getUpload: async () =>
            new Upload({
              id,
              offset: 0,
              size: 1,
              metadata: { owner: "someone", targetPath: ".." },
            }),
        },
        user,
        id,
      ).pipe(Effect.provide(driveLayer), Effect.flip);
      expect(failure).toMatchObject({
        code: "FORBIDDEN",
        message: "This upload belongs to another user.",
      });
    }),
);

it.effect(
  "keeps reservations from another browser indistinguishable from missing uploads",
  () =>
    Effect.gen(function* () {
      const request = new Request("https://example.test", { method: "HEAD" });
      const service: RequestUploads["Service"] = {
        read: () =>
          Effect.succeed({
            id,
            requestId: "link",
            uploaderHash: "other",
            size: 1,
            createdAt: 0,
          }),
        hash: () => Effect.succeed("mine"),
        unlocked: () =>
          expect.fail("Password checked for an unrelated uploader"),
        limit: () => Effect.void,
        maxActive: 20,
      };
      const links = Layer.succeed(Links, {
        share: () => Effect.succeed(null),
        revoked: () => Effect.succeed(false),
        request: () => expect.fail("Link read for an unrelated uploader"),
        access: () => expect.fail("Owner looked up for an unrelated uploader"),
      });
      const attempt = (host: RequestUploads["Service"]) =>
        reserved(request, id, "arriving").pipe(
          Effect.provide(
            Layer.mergeAll(
              links,
              driveLayer,
              Layer.succeed(RequestUploads, host),
            ),
          ),
          Effect.flip,
        );
      const denied = yield* attempt(service);
      const missing = yield* attempt({
        ...service,
        read: () => Effect.succeed(null),
      });
      const refusal = {
        status_code: 404,
        body: "This upload expired or was cancelled. Start it again.",
      };
      expect(denied).toMatchObject(refusal);
      expect(missing).toMatchObject(refusal);
    }),
);

it.effect(
  "clears failed publication and releases the HEAD lock for retry",
  () =>
    Effect.gen(function* () {
      const finisher = make({
        isFinished: async () => false,
        getUpload: async () =>
          new Upload({ id, offset: 1, size: 1, metadata: { filename: "a" } }),
      });
      const failure = new DriveFailure({
        operation: "publish",
        cause: "disk full",
      });
      const request = new Request("https://example.test", { method: "HEAD" });
      expect(
        yield* Effect.flip(finisher.recover(request, id, () => failure)),
      ).toBe(failure);
      expect(yield* Effect.flip(finisher.finish(id, () => failure))).toBe(
        failure,
      );
      let published = 0;
      yield* finisher.finish(id, () =>
        Effect.sync(() => {
          published++;
        }),
      );
      expect(published).toBe(1);
    }).pipe(Effect.provide(driveLayer)),
);
