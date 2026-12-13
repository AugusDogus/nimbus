import * as Predicate from "effect/Predicate";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type DriveFailure, check } from "@nimbus/api/drive-runtime";
import { recordAudit } from "@nimbus/api/audit";
import type { PasswordAttempts } from "../../lib/password-attempts";
import {
  AdminChange,
  AuthRefusal,
  SignInLimited,
  SignIn,
  SocialSignIn,
  NewSession,
} from "../contracts/auth-hooks";

type Read<A> = Effect.Effect<A, DriveFailure>;
export class AuthAccounts extends Context.Service<
  AuthAccounts,
  {
    readonly hasUsers: Read<boolean>;
    readonly hasTrash: (userId: string) => Read<boolean>;
    readonly roles: Read<
      readonly { id: string; role: string | null; banned: boolean | null }[]
    >;
    readonly syncGroups: (userId: string, groups: string[]) => Read<void>;
  }
>()("@nimbus/web/server/implementation/auth-hooks/AuthAccounts") {}

const signedIn = Schema.decodeUnknownOption(NewSession);
const change = Schema.decodeUnknownOption(AdminChange);
const signIn = Schema.decodeUnknownOption(SignIn);
const postsIdToken = Schema.is(SocialSignIn);
const includesAdmin = (role: string | readonly string[]) =>
  (Predicate.isString(role) ? role.split(",") : role).includes("admin");
const registrationClosed = () =>
  new AuthRefusal({
    status: "FORBIDDEN",
    message:
      "Registration is closed. Ask your server administrator to create an account.",
  });

export const beforeCreation = Effect.fn("Auth.beforeCreation")(function* (
  path: string | undefined,
  oidc: boolean,
  emailVerified: boolean,
) {
  const accounts = yield* AuthAccounts;
  const existing = yield* accounts.hasUsers;
  if (path === "/sign-up/email" && existing) return yield* registrationClosed();
  if (!oidc) return;
  if (!existing)
    return yield* new AuthRefusal({
      status: "FORBIDDEN",
      code: "administrator_required",
      message:
        "Create the administrator account with a password before using single sign-on.",
    });
  if (!emailVerified)
    return yield* new AuthRefusal({
      status: "FORBIDDEN",
      code: "email_not_verified",
      message:
        "Your identity provider has not verified your email address, so Nimbus did not create an account. Verify it with your provider and try again.",
    });
});

const adminPaths = [
  "/admin/set-role",
  "/admin/ban-user",
  "/admin/remove-user",
  "/admin/update-user",
];

export const beforeRequest = Effect.fn("Auth.beforeRequest")(function* (
  path: string,
  body: unknown,
  attempts: PasswordAttempts,
  address: string,
) {
  if (path === "/sign-in/social" && postsIdToken(body))
    return yield* new AuthRefusal({
      status: "BAD_REQUEST",
      message:
        "Sign in with single sign-on from the Nimbus sign-in page. Posting an ID token is not supported, and no account was signed in or created.",
    });
  if (path === "/sign-in/email") {
    const attempt = signIn(body);
    if (Option.isNone(attempt)) return;
    const now = yield* Clock.currentTimeMillis;
    const decision = yield* check("admit password attempt", () =>
      attempts.admit(attempt.value.email, address, now),
    );
    if (!decision.allowed)
      return yield* new SignInLimited({
        retryAfterSeconds: decision.retryAfterSeconds,
      });
    return;
  }
  const accounts = yield* AuthAccounts;
  if (path === "/sign-up/email") {
    if (yield* accounts.hasUsers) return yield* registrationClosed();
    return;
  }
  if (!adminPaths.includes(path)) return;
  const parsed = change(body);
  if (Option.isNone(parsed)) return;
  const { userId, role: directRole, data } = parsed.value;
  if (path === "/admin/remove-user" && (yield* accounts.hasTrash(userId)))
    return yield* new AuthRefusal({
      status: "CONFLICT",
      message:
        "This account still has files in trash. Restore or permanently delete those files before removing the account. Its files and account are unchanged.",
    });
  const role = directRole ?? data?.role;
  const removesAccess =
    path === "/admin/ban-user" ||
    path === "/admin/remove-user" ||
    data?.banned === true ||
    (role !== undefined && !includesAdmin(role));
  if (!removesAccess) return;
  const users = yield* accounts.roles;
  const admins = users.filter(
    (entry) => !entry.banned && includesAdmin(entry.role ?? "user"),
  );
  if (admins.length === 1 && admins[0]?.id === userId)
    return yield* new AuthRefusal({
      status: "FORBIDDEN",
      message:
        "Nimbus needs an active administrator. Promote another account before changing this administrator.",
    });
});

export const rememberAddress = Effect.fn("Auth.rememberAddress")(function* (
  body: unknown,
  attempts: PasswordAttempts,
  address: string,
) {
  const attempt = signIn(body);
  if (Option.isSome(attempt))
    yield* check("remember password sign-in", () =>
      attempts.succeeded(attempt.value.email, address),
    );
});

export function makeProviderGroups() {
  const pending = new Map<string, { groups: string[]; expires: number }>();
  const remember = (email: string, groups: string[], now: number) => {
    pending.set(email.toLowerCase(), { groups, expires: now + 5 * 60 * 1000 });
  };
  const sync = Effect.fn("Auth.syncProviderGroups")(function* (
    newSession: unknown,
  ) {
    const created = signedIn(newSession);
    if (Option.isNone(created)) return;
    const { id, email } = created.value.user;
    const key = email.toLowerCase();
    const claim = pending.get(key);
    pending.delete(key);
    if (!claim || claim.expires < (yield* Clock.currentTimeMillis)) return;
    const accounts = yield* AuthAccounts;
    yield* accounts.syncGroups(id, claim.groups);
    recordAudit({
      action: "account.updated",
      actor: { type: "system" },
      target: { type: "user", id, label: email },
      details: { groupsFromProvider: claim.groups.join(",") },
    });
  });
  return { remember, sync };
}
