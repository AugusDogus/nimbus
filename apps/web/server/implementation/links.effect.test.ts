import { expect, it } from "@effect/vitest";
import { linkTargets } from "@nimbus/api/link-targets-testing";
import * as Effect from "effect/Effect";
import { accessFor } from "@nimbus/api/access";
import type { Share } from "@nimbus/api/drive-store";
import { DriveFailure, DriveRefusal } from "@nimbus/api/drive-runtime";
import { Links, download, stillOpens } from "./links";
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
  targets: linkTargets("private"),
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

const member = (paths: readonly string[]) =>
  accessFor(
    {
      id: "owner",
      name: "Owner",
      role: "user",
      banned: false,
      email: "owner@example.test",
    },
    paths.map((path) => ({
      id: path,
      path,
      subject: { type: "user", id: "owner" },
      permission: "admin",
    })),
  );
const items: Share = {
  ...share,
  targets: linkTargets("docs", "photos/trip", "notes.txt"),
  downloadCount: 0,
  maxDownloads: null,
};

const itemsLink = (owner: ReturnType<typeof member>, link = items) =>
  resolve({
    share: () => Effect.succeed(link),
    access: () => Effect.succeed(owner),
  });

it.effect(
  "opens only the items of a link its creator may still share, and nothing once none is left",
  () =>
    Effect.gen(function* () {
      const partly = yield* itemsLink(member(["docs", "notes.txt"]));
      expect([...partly.open]).toEqual(["docs", "notes.txt"]);
      expect(partly.share.targets).toHaveLength(3);
      const inside = yield* itemsLink(member(["photos"]));
      expect([...inside.open]).toEqual(["photos/trip"]);
      expect(
        yield* Effect.flip(itemsLink(member(["elsewhere", "photos/trips"]))),
      ).toMatchObject({
        code: "NOT_FOUND",
        message: "This share link is no longer available.",
      });
    }),
);

it.effect("refuses an expired or used-up link to several items", () =>
  Effect.gen(function* () {
    const owner = member(["docs", "photos", "notes.txt"]);
    expect(
      (yield* Effect.flip(itemsLink(owner, { ...items, expiresAt: 0 })))
        .message,
    ).toBe(DeadShareMessage.expired);
    const usedUp = { ...items, maxDownloads: 2, downloadCount: 2 };
    expect(
      (yield* Effect.flip(
        resolve(
          {
            share: () => Effect.succeed(usedUp),
            access: () => Effect.succeed(owner),
          },
          "refuse",
        ),
      )).message,
    ).toBe(DeadShareMessage.exhausted);
  }),
);

it.effect(
  "an item still opens through its link only while the link still holds it and its creator manages it",
  () =>
    Effect.gen(function* () {
      const check = (overrides: Partial<Links["Service"]>, within: string) =>
        stillOpens("token", within).pipe(
          Effect.provideService(Links, { ...host, ...overrides }),
        );
      expect(yield* check({}, "private")).toBe(true);
      expect(yield* check({}, "elsewhere")).toBe(false);
      expect(
        yield* check(
          {
            share: () =>
              Effect.succeed({ ...share, targets: linkTargets("moved") }),
          },
          "private",
        ),
      ).toBe(false);
      expect(
        yield* check({ share: () => Effect.succeed(null) }, "private"),
      ).toBe(false);
      const reader = accessFor({ ...creator.user, role: "user" }, []);
      expect(
        yield* check({ access: () => Effect.succeed(reader) }, "private"),
      ).toBe(false);
      const failure = new DriveFailure({ operation: "read", cause: "offline" });
      expect(
        yield* Effect.flip(check({ share: () => failure }, "private")),
      ).toBe(failure);
    }),
);
