import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { auditUser, recordAudit } from "@nimbus/api/audit";
import { type DriveFailure, io } from "@nimbus/api/drive-runtime";
import type { DriveStore } from "@nimbus/api/drive-store";
import {
  Administrator,
  AuthRefusal,
  Impersonated,
  TargetAccount,
  type Account,
} from "../contracts/auth-hooks";

const administrator = Schema.decodeUnknownOption(Administrator);
const impersonated = Schema.is(Impersonated);
const targetAccount = Schema.decodeUnknownOption(TargetAccount);

export const checkImpersonation = Effect.fn("Auth.checkImpersonation")(
  function* (session: () => Promise<unknown>) {
    if (impersonated(yield* io("check impersonation", session)))
      return yield* new AuthRefusal({
        status: "FORBIDDEN",
        code: "impersonation_restricted",
        message:
          "You are signed in as this person by an administrator, so you cannot change their password, email, sign-in methods or sessions. Stop impersonating to return to your own account. Nothing was changed.",
      });
  },
);

export const revokeSession = Effect.fn("Auth.revokeSession")(function* (
  actor: Account,
  currentToken: string,
  id: string,
  find: () => Promise<{ token: string; userAgent: string | null } | null>,
  remove: (token: string) => Promise<unknown>,
) {
  const target = yield* io("find owned session", find);
  if (!target)
    return yield* new AuthRefusal({
      status: "NOT_FOUND",
      message:
        "That session has already ended. Refresh the page to see your current sessions.",
    });
  if (target.token === currentToken)
    return yield* new AuthRefusal({
      status: "BAD_REQUEST",
      message: "This is the session you are using now. Use Sign out to end it.",
    });
  yield* io("delete owned session", () => remove(target.token));
  recordAudit({
    action: "auth.session_revoked",
    actor: auditUser(actor),
    target: { type: "session", id, label: target.userAgent ?? undefined },
  });
});

export type Disconnect = (
  userId: string,
  by: string,
) => Effect.Effect<number, DriveFailure>;
export type SecurityOptions = {
  appPasswords: Pick<DriveStore, "listAppPasswords" | "removeAppPassword">;
  disconnect: Disconnect;
};

const reasons = new Map([
  ["/change-password", "password_changed"],
  ["/revoke-sessions", "signed_out_everywhere"],
  ["/admin/revoke-user-sessions", "signed_out_everywhere"],
  ["/admin/set-user-password", "password_set"],
]);

export const disconnectsMcp = (path: string) => reasons.has(path);

export const afterChange = Effect.fn("Auth.afterChange")(function* (
  disconnect: Disconnect,
  path: string,
  body: unknown,
  sessionUserId: string | undefined,
) {
  const by = reasons.get(path);
  if (!by) return;
  const userId = path.startsWith("/admin/")
    ? Option.getOrUndefined(targetAccount(body))?.userId
    : sessionUserId;
  if (userId) yield* disconnect(userId, by);
});

type Factors = {
  find: () => Promise<Account | null>;
  remove: (model: "twoFactor" | "passkey", userId: string) => Promise<unknown>;
  removeTrust: (userId: string) => Promise<unknown>;
  disable: (userId: string) => Promise<unknown>;
  revokeSessions: (userId: string) => Promise<unknown>;
};

export const resetFactors = Effect.fn("Auth.resetFactors")(function* (
  actor: Account,
  requested: string,
  { appPasswords, disconnect }: SecurityOptions,
  factors: Factors,
) {
  const role = administrator(actor);
  if (Option.isNone(role) || !role.value.role.split(",").includes("admin"))
    return yield* new AuthRefusal({
      status: "FORBIDDEN",
      message:
        "Only server administrators can reset another account's sign-in methods.",
    });
  if (requested === actor.id)
    return yield* new AuthRefusal({
      status: "BAD_REQUEST",
      message:
        "Manage your own authenticator and passkeys in Settings, Account.",
    });
  const target = yield* io(
    "load account for second factor reset",
    factors.find,
  );
  if (!target)
    return yield* new AuthRefusal({
      status: "NOT_FOUND",
      message: "That account no longer exists. Nothing was changed.",
    });
  const userId = target.id;
  yield* io("delete authenticator", () => factors.remove("twoFactor", userId));
  yield* io("delete passkeys", () => factors.remove("passkey", userId));
  yield* io("remove trusted devices", () => factors.removeTrust(userId));
  yield* io("disable two-factor authentication", () => factors.disable(userId));
  yield* io("revoke account sessions", () => factors.revokeSessions(userId));
  const revoked = yield* io("list app passwords", () =>
    appPasswords.listAppPasswords(userId),
  );
  for (const password of revoked)
    yield* io("remove app password", () =>
      appPasswords.removeAppPassword(password.id, userId),
    );
  const mcpClientsDisconnected = yield* disconnect(
    userId,
    "sign_in_methods_reset",
  );
  recordAudit({
    action: "account.second_factors_reset",
    actor: auditUser(actor),
    target: { type: "user", id: userId, label: target.email },
    details: { appPasswordsRevoked: revoked.length, mcpClientsDisconnected },
  });
}, Effect.uninterruptible);
