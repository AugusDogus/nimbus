import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import {
  AuthAccounts,
  beforeCreation,
  beforeRequest,
  makeProviderGroups,
} from "./auth-hooks";
import {
  afterChange,
  checkImpersonation,
  revokeSession,
} from "./auth-security";
import { makeReplayGuard } from "./auth-totp";

const accounts = (overrides: Partial<AuthAccounts["Service"]> = {}) =>
  Layer.succeed(AuthAccounts, {
    hasUsers: Effect.succeed(true),
    hasTrash: () => Effect.succeed(false),
    roles: Effect.succeed([
      { id: "admin", role: "user,admin", banned: false },
      { id: "other", role: "admin", banned: true },
    ]),
    syncGroups: () => Effect.void,
    ...overrides,
  });
const attempts = {
  admit: () => ({ allowed: true }) as const,
  succeeded: () => undefined,
};

it.effect(
  "rejects posted ID tokens and protects the last active administrator",
  () =>
    Effect.gen(function* () {
      const before = (path: string, body: unknown) =>
        beforeRequest(path, body, attempts, "address").pipe(
          Effect.provide(accounts()),
        );
      yield* before("/sign-in/social", { provider: "oidc" });
      const denied = yield* Effect.flip(
        before("/sign-in/social", { idToken: null }),
      );
      expect(denied).toMatchObject({ status: "BAD_REQUEST" });
      const result = yield* Effect.flip(
        before("/admin/update-user", {
          userId: "admin",
          data: { role: ["user"] },
        }),
      );
      expect(result).toMatchObject({ status: "FORBIDDEN" });
    }),
);

it.effect("requires initial setup before checking an OIDC address", () =>
  Effect.gen(function* () {
    const check = (hasUsers: boolean) =>
      beforeCreation("/callback/:id", true, false).pipe(
        Effect.provide(accounts({ hasUsers: Effect.succeed(hasUsers) })),
        Effect.flip,
      );
    expect(yield* check(false)).toMatchObject({
      code: "administrator_required",
    });
    expect(yield* check(true)).toMatchObject({ code: "email_not_verified" });
  }),
);

it.effect(
  "consumes a provider membership claim once even on database failure",
  () =>
    Effect.gen(function* () {
      const claim = makeProviderGroups();
      claim.remember("User@example.test", ["team"], 0);
      const writes: string[][] = [];
      const sync = claim
        .sync({ user: { email: "user@example.test", id: "member" } })
        .pipe(
          Effect.provide(
            accounts({
              syncGroups: (_, names) => {
                writes.push(names);
                return new DriveFailure({
                  operation: "sync",
                  cause: "unavailable",
                });
              },
            }),
          ),
        );
      expect(yield* Effect.flip(sync)).toMatchObject({ operation: "sync" });
      yield* sync;
      expect(writes).toEqual([["team"]]);
    }),
);

it.effect(
  "only a failed verification releases its own authenticator code",
  () =>
    Effect.gen(function* () {
      const used = new Set<string>();
      const replay = makeReplayGuard(
        {
          spend: (key) => {
            if (used.has(key)) return false;
            used.add(key);
            return true;
          },
          unspend: (key) => {
            used.delete(key);
          },
        },
        (value) => value,
      );
      const first = new Request("https://test.invalid/verify");
      const other = new Request("https://test.invalid/verify");
      const reserve = (request: Request, code: string) =>
        replay.reserve(
          request,
          { code },
          {
            session: async () => null,
            challenge: async () => "cookie",
            verification: async () => ({ value: "member" }),
          },
        );
      yield* reserve(first, "000 123");
      expect(yield* Effect.flip(reserve(other, "000123"))).toMatchObject({
        code: "TOTP_ALREADY_USED",
      });
      yield* replay.failed(other);
      expect(yield* Effect.flip(reserve(other, "000123"))).toMatchObject({
        code: "TOTP_ALREADY_USED",
      });
      yield* replay.failed(first);
      yield* reserve(other, "000123");
    }),
);

it.effect(
  "prevents impersonated changes and refusal of the current session leaves it active",
  () =>
    Effect.gen(function* () {
      const denied = yield* Effect.flip(
        checkImpersonation(async () => ({
          session: { impersonatedBy: "admin" },
        })),
      );
      expect(denied).toMatchObject({ code: "impersonation_restricted" });
      const deleted: string[] = [];
      const result = yield* Effect.flip(
        revokeSession(
          { id: "member", email: "member@example.test" },
          "current",
          "session",
          async () => ({ token: "current", userAgent: null }),
          async (token) => deleted.push(token),
        ),
      );
      expect(result).toMatchObject({ status: "BAD_REQUEST" });
      expect(deleted).toEqual([]);
    }),
);

it.effect(
  "uses the target account for administrator resets and the actor for password changes",
  () =>
    Effect.gen(function* () {
      const calls: string[][] = [];
      const disconnect = (id: string, by: string) =>
        Effect.sync(() => calls.push([id, by]));
      yield* afterChange(disconnect, "/admin/set-user-password", {}, "admin");
      yield* afterChange(
        disconnect,
        "/admin/set-user-password",
        { userId: "member" },
        "admin",
      );
      yield* afterChange(
        disconnect,
        "/change-password",
        { userId: "member" },
        "admin",
      );
      expect(calls).toEqual([
        ["member", "password_set"],
        ["admin", "password_changed"],
      ]);
    }),
);
