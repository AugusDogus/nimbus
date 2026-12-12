import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { accessFor } from "@nimbus/api/access";
import { DriveFailure, DriveRefusal } from "@nimbus/api/drive-runtime";
import { Links, download } from "./links";
import { DeadShareMessage } from "../dead-share-message";

const creator = accessFor(
  {
    id: "owner",
    name: "Owner",
    role: "admin",
    banned: false,
    email: "owner@example.test",
  },
  [],
);
const share = {
  id: "share",
  token: "token",
  path: "private",
  createdBy: "owner",
  createdAt: 0,
  expiresAt: null,
  passwordHash: null,
  downloadCount: 1,
  maxDownloads: 1,
  mode: "download",
} as const;
const host: Links["Service"] = {
  share: () => Effect.succeed(share),
  revoked: () => Effect.succeed(false),
  request: () => Effect.succeed(null),
  access: () => Effect.succeed(creator),
};
const resolve = (
  overrides: Partial<Links["Service"]>,
  policy: "allow" | "refuse" = "allow",
) =>
  download("token", policy).pipe(
    Effect.provideService(Links, { ...host, ...overrides }),
  );

it.effect("only the counted transfer path can continue after the limit", () =>
  Effect.gen(function* () {
    expect((yield* Effect.flip(resolve({}, "refuse"))).message).toBe(
      DeadShareMessage.exhausted,
    );
    expect((yield* resolve({})).share).toBe(share);
  }),
);

it.effect("hides an inactive creator and distinguishes a failed store", () =>
  Effect.gen(function* () {
    const disabled = new DriveRefusal({
      code: "UNAUTHORIZED",
      message: "private account id",
    });
    const denied = yield* Effect.flip(resolve({ access: () => disabled }));
    expect(denied).toMatchObject({
      code: "NOT_FOUND",
      message: "This share link is no longer available.",
    });
    const failure = new DriveFailure({
      operation: "read account",
      cause: "offline",
    });
    expect(yield* Effect.flip(resolve({ access: () => failure }))).toBe(
      failure,
    );
  }),
);

it.effect("checks revocation only when the share is gone", () =>
  Effect.gen(function* () {
    const missing = () => Effect.succeed(null);
    expect((yield* Effect.flip(resolve({ share: missing }))).message).toBe(
      DeadShareMessage.unknown,
    );
    expect(
      (yield* Effect.flip(
        resolve({ share: missing, revoked: () => Effect.succeed(true) }),
      )).message,
    ).toBe(DeadShareMessage.revoked);
  }),
);
