import * as Option from "effect/Option";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DriveRefusal } from "@nimbus/api/drive-runtime";
import { auditActions } from "@nimbus/api/audit";
import { deviceLabel } from "../../lib/device-label";
import type { makeAccountStore } from "../account-store";
import { AuditQuery } from "../audit-log";
import { SignedIn, type AuditFilters } from "../contracts/account";

export class AccountStore extends Context.Service<
  AccountStore,
  ReturnType<typeof makeAccountStore>
>()("@nimbus/web/server/implementation/account/AccountStore") {}

const decodeSession = Schema.decodeUnknownOption(SignedIn);

export const signedIn = Effect.fn("Account.signedIn")(function* (
  session: unknown,
) {
  const result = decodeSession(session);
  if (Option.isNone(result))
    return yield* new DriveRefusal({
      code: "UNAUTHORIZED",
      message: "Authentication required",
    });
  return result.value;
});

export const options = Effect.fn("Account.options")(function* (
  singleSignOn: string | null,
  passwordReset: boolean,
) {
  const store = yield* AccountStore;
  return {
    setupAvailable: !(yield* store.hasAccounts),
    singleSignOn,
    passwordReset,
  };
});

export const overview = Effect.fn("Account.overview")(function* (
  session: unknown,
) {
  const { user: profile, session: current } = yield* signedIn(session);
  const store = yield* AccountStore;
  const twoFactorEnabled = yield* store.twoFactorEnabled(profile.id);
  const activeSessions = yield* store.sessions(
    profile.id,
    yield* Clock.currentTimeMillis,
  );
  const passkeys = yield* store.passkeys(profile.id);
  return {
    name: profile.name,
    email: profile.email,
    twoFactorEnabled,
    passkeys: passkeys.map((entry) => ({
      id: entry.id,
      name: entry.name?.trim() || "Passkey",
      createdAt: entry.createdAt?.getTime() ?? null,
      synced: entry.deviceType === "multiDevice",
    })),
    sessions: activeSessions.map((entry) => ({
      id: entry.id,
      device: deviceLabel(entry.userAgent),
      mobile: /Mobile|Android|iPhone|iPad/.test(entry.userAgent ?? ""),
      ip: entry.ipAddress,
      lastActive: entry.updatedAt.getTime(),
      current: entry.id === current.id,
    })),
  };
});

export const settings = Effect.fn("Account.settings")(function* (
  userId: string,
) {
  const store = yield* AccountStore;
  const serverUrl = yield* store.mcpUrl;
  if (serverUrl === null) return { kind: "unavailable" } as const;
  return {
    kind: "enabled" as const,
    serverUrl,
    connections: yield* store.connections(userId),
  };
});

export const audit = Effect.fn("Account.audit")(function* (
  admin: boolean,
  input: AuditFilters,
) {
  if (!admin)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message: "Only server administrators can open this page.",
    });
  const store = yield* AccountStore;
  const query = AuditQuery.fromSearchParams(input);
  const page = yield* store.audit(query);
  return {
    ...page,
    accounts: yield* store.accounts,
    actions: auditActions,
    before: query.before ?? null,
  };
});
