import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, genericOAuth, twoFactor } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import { check, io, DriveFailure } from "@nimbus/api/drive-runtime";
import { runAuth } from "./auth-runtime";
import * as Hooks from "../server/implementation/auth-hooks";
import {
  InvalidAuthOrigin,
  type Account,
} from "../server/contracts/auth-hooks";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { auditUser, recordAudit } from "@nimbus/api/audit";
import { Homes } from "@nimbus/api/homes";
import { grants, groupMembers, groups, trash, user } from "../server/db/schema";
import { ClientIp, clientIpHeader } from "../server/client-ip";
import type { Database } from "../server/db/connection";
import { HtmlText } from "../server/html-text";
import type { MailMessage } from "../server/mail";
import { createDriveStore } from "../server/drive-store";
import { revokeUserConnectionsEffect } from "../server/implementation/mcp-connections";
import { DEVICE_REVOCATION_REASONS } from "../server/db/library-schema";
import { PairedDevices } from "../server/libraries/paired-devices";
import { RateLimiter } from "../server/rate-limit";
import { finishAuthResponse, nimbusAudit } from "./auth-audit";
import { nimbusSecurityEffects } from "./auth-security";
import { OidcConfig, oidcProviderId } from "./oidc-config";
import { PasswordAttempts } from "./password-attempts";
import { GuessBudgets } from "../server/guess-budgets";
import { totpReplayGuard } from "./totp-replay";

/**
 * What the Nimbus Better Auth configuration depends on. `auth.ts` builds it from the
 * environment; tests pass a migrated temporary database and their own settings.
 */
export type NimbusAuthOptions = {
  db: Database;
  oidc: OidcConfig;
  /** Sends password reset email, or null when SMTP is off. */
  sendMail: ((message: MailMessage) => Promise<void>) | null;
  /** The public origin: BETTER_AUTH_URL, or the local default when it is unset. */
  origin: PublicOrigin;
  trustedOrigins: string[];
  /** Tests only; the server reads BETTER_AUTH_SECRET from the environment. */
  secret?: string;
};

export type PublicOrigin =
  | { kind: "configured"; url: URL }
  | { kind: "local-default"; url: URL };

/** The rate-limit bucket of the address the server derived for this request. */
const clientAddress = (headers: Headers | undefined) =>
  ClientIp.bucket(headers?.get(clientIpHeader) ?? "unknown");

const accountsLayer = (db: Database) =>
  Layer.succeed(Hooks.AuthAccounts, {
    hasUsers: check(
      "check registration",
      () => db.select({ id: user.id }).from(user).limit(1).get() !== undefined,
    ),
    hasTrash: (userId) =>
      check(
        "check account trash",
        () =>
          db
            .select({ id: trash.id })
            .from(trash)
            .where(eq(trash.deletedBy, userId))
            .limit(1)
            .get() !== undefined,
      ),
    roles: check("load administrator roles", () =>
      db
        .select({ id: user.id, role: user.role, banned: user.banned })
        .from(user)
        .all(),
    ),
    syncGroups: (userId, names) =>
      check("synchronize provider groups", () => {
        // The provider is the source of truth for all of this person's group memberships:
        // groups it names are joined and every other membership is removed, so access ends
        // when the provider drops someone from a group. Groups are never created here.
        const matched = names.length
          ? db
              .select({ id: groups.id })
              .from(groups)
              .where(inArray(groups.name, names))
              .all()
          : [];
        const ids = matched.map((group) => group.id);
        // Synchronous, so the transaction commits exactly these statements.
        db.transaction((tx) => {
          tx.delete(groupMembers)
            .where(
              ids.length
                ? and(
                    eq(groupMembers.userId, userId),
                    notInArray(groupMembers.groupId, ids),
                  )
                : eq(groupMembers.userId, userId),
            )
            .run();
          if (ids.length)
            tx.insert(groupMembers)
              .values(ids.map((groupId) => ({ groupId, userId })))
              .onConflictDoNothing()
              .run();
        });
      }),
  });

type Deliver = (message: MailMessage) => Effect.Effect<void, DriveFailure>;

export function createNimbusAuth({ sendMail, ...options }: NimbusAuthOptions) {
  return createNimbusAuthEffects({
    ...options,
    sendMail: sendMail
      ? (message) => io("send password reset email", () => sendMail(message))
      : null,
  });
}

export function createNimbusAuthEffects({
  db,
  oidc: oidcConfig,
  sendMail,
  origin,
  trustedOrigins,
  secret,
}: Omit<NimbusAuthOptions, "sendMail"> & { sendMail: Deliver | null }) {
  const publicOrigin = origin.url;
  // Without a configured origin Better Auth builds links from the request's Host header,
  // which anyone can set, so an emailed reset link could point at another site.
  if (sendMail && origin.kind !== "configured")
    throw new InvalidAuthOrigin({
      message:
        "Nimbus email is configured but BETTER_AUTH_URL is not set. Set BETTER_AUTH_URL to the public address of this server, such as https://files.example.com, so password reset links point at it. Nimbus did not start; no accounts or settings were changed.",
    });
  const passwordAttempts = PasswordAttempts.create();
  const accounts = accountsLayer(db);
  const drive = createDriveStore(db);
  const disconnectMcpClients = Effect.fn("Auth.disconnectMcpClients")(
    function* (userId: string, by: string) {
      const reason = DEVICE_REVOCATION_REASONS.find((known) => known === by);
      if (reason)
        yield* PairedDevices.revokeForUserEffect(
          { db, now: Date.now },
          userId,
          reason,
        );
      return yield* revokeUserConnectionsEffect(
        db,
        userId,
        yield* Clock.currentTimeMillis,
        by,
      ).pipe(
        Effect.mapError(
          ({ operation, cause }) => new DriveFailure({ operation, cause }),
        ),
      );
    },
    Effect.uninterruptible,
  );

  const afterCreation = Effect.fn("Auth.afterCreation")(function* (
    created: Account,
  ) {
    // Only the first account can become an administrator automatically.
    yield* check("elect initial administrator", () =>
      db
        .update(user)
        .set({ role: "admin" })
        .where(
          sql`${user.id} = ${created.id} AND ${user.id} = (SELECT id FROM user ORDER BY created_at, id LIMIT 1) AND NOT EXISTS (SELECT 1 FROM user WHERE instr(',' || role || ',', ',admin,') > 0)`,
        )
        .run(),
    );
    return yield* Homes.provisionEffect(drive, created);
  });

  const afterUpdate = Effect.fn("Auth.afterUpdate")(function* (
    updated: Account & { banned?: unknown; twoFactorEnabled?: unknown },
    path: string | undefined,
  ) {
    if (updated.banned === true)
      yield* PairedDevices.revokeForUserEffect(
        { db, now: Date.now },
        updated.id,
        "account_disabled",
      );
    if (path === "/two-factor/verify-totp" && updated.twoFactorEnabled === true)
      recordAudit({
        action: "auth.two_factor_enabled",
        actor: auditUser(updated),
      });
  });

  // Single sign-on is the only OAuth provider, so every OAuth callback belongs to it.
  // Better Auth may report the templated route ("/callback/:id") rather than the URL.
  const isOidcCallback = (path: string | undefined) =>
    oidcConfig.kind === "oidc" && (path?.startsWith("/callback/") ?? false);

  // Caps reset emails per account so many clients cannot flood one mailbox.
  const resetEmails = RateLimiter.shared("password-reset-recipient", {
    limit: 3,
    windowMs: 60 * 60 * 1000,
  });

  const providerGroups = Hooks.makeProviderGroups();

  const oidcPlugins: BetterAuthPlugin[] =
    oidcConfig.kind === "oidc"
      ? [
          genericOAuth({
            config: [
              {
                providerId: oidcProviderId,
                name: oidcConfig.label,
                clientId: oidcConfig.clientId,
                clientSecret: oidcConfig.clientSecret,
                discoveryUrl: OidcConfig.discoveryUrl(oidcConfig),
                scopes: ["openid", "profile", "email"],
                requireIdTokenVerification: true,
                requireEmailVerification: true,
                disableSignUp: !oidcConfig.autoProvision,
                overrideUserInfo: false,
                mapProfileToUser(profile) {
                  const groupsClaim =
                    oidcConfig.kind === "oidc" ? oidcConfig.groupsClaim : null;
                  if (groupsClaim && typeof profile.email === "string")
                    providerGroups.remember(
                      profile.email,
                      OidcConfig.groups(profile, groupsClaim),
                      Date.now(),
                    );
                  return {};
                },
              },
            ],
          }),
        ]
      : [];

  return betterAuth({
    ...(secret !== undefined && { secret }),
    ...(origin.kind === "configured" && { baseURL: origin.url.origin }),
    database: drizzleAdapter(db, {
      provider: "sqlite",
    }),
    trustedOrigins,
    // Nimbus has no UI for these. Two take session tokens, which never reach the browser
    // (Nimbus revokes sessions by ID), and the rest link, unlink or hand out provider tokens.
    disabledPaths: [
      "/link-social",
      "/unlink-account",
      "/revoke-session",
      "/admin/revoke-user-session",
      "/get-access-token",
      "/refresh-token",
    ],
    advanced: {
      // The custom server derives this header from the socket and NIMBUS_TRUSTED_PROXIES.
      ipAddress: { ipAddressHeaders: [clientIpHeader] },
      useSecureCookies: publicOrigin.protocol === "https:",
    },
    rateLimit: {
      enabled: true,
      // Kept with the other guess budgets, in the database once the server starts, so a
      // restart or an update never resets the sign-in limits.
      customStorage: GuessBudgets.authStorage(),
      window: 60,
      max: 600,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 3600, max: 10 },
        "/request-password-reset": { window: 3600, max: 5 },
        "/reset-password": { window: 3600, max: 10 },
        "/change-password": { window: 600, max: 10 },
        "/two-factor/*": { window: 60, max: 10 },
        "/passkey/verify-authentication": { window: 60, max: 20 },
        "/get-session": false,
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: [],
        allowDifferentEmails: false,
      },
    },
    hooks: {
      before: createAuthMiddleware((context) =>
        runAuth(
          Hooks.beforeRequest(
            context.path,
            context.body,
            passwordAttempts,
            clientAddress(context.headers),
          ).pipe(Effect.provide(accounts)),
        ),
      ),
      after: createAuthMiddleware(async (context) => {
        if (
          context.path === "/sign-in/email" &&
          !(context.context.returned instanceof APIError)
        )
          return runAuth(
            Hooks.rememberAddress(
              context.body,
              passwordAttempts,
              clientAddress(context.headers),
            ),
          );
        if (
          isOidcCallback(context.path) &&
          oidcConfig.kind === "oidc" &&
          oidcConfig.groupsClaim
        )
          await runAuth(
            providerGroups
              .sync(context.context.newSession)
              .pipe(Effect.provide(accounts)),
          );
      }),
    },
    session: {
      cookieCache: {
        enabled: false,
        maxAge: 5 * 60,
      },
    },
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: true,
      async onPasswordReset({ user: account }) {
        await runAuth(disconnectMcpClients(account.id, "password_reset"));
      },
      resetPasswordTokenExpiresIn: 60 * 60,
      ...(sendMail && {
        async sendResetPassword({ user: account, url }) {
          // The response stays the same either way, so this reveals nothing to the requester.
          if (!resetEmails.consume(account.id).allowed) return;
          // Deliver in the background so response timing does not reveal whether an account exists.
          void runAuth(
            sendMail({
              to: account.email,
              subject: "Reset your Nimbus password",
              text: `Someone asked to reset the password for your Nimbus account.\n\nOpen this link within one hour to choose a new password:\n${url}\n\nIf you did not ask for this, ignore this email. Your password has not changed.`,
              html: `<p>Someone asked to reset the password for your Nimbus account.</p><p><a href="${HtmlText.escape(url)}">Choose a new password</a>. The link works for one hour.</p><p>If you did not ask for this, ignore this email. Your password has not changed.</p>`,
            }),
          ).catch((error: unknown) =>
            console.error(
              `Nimbus could not send a password reset email for account ${account.id}. The reset link was not delivered; the password is unchanged. Check the NIMBUS_SMTP_* settings and the mail server logs.`,
              error,
            ),
          );
        },
      }),
    },
    databaseHooks: {
      user: {
        create: {
          async before(data, context) {
            const path = context?.path ?? undefined;
            const oidc = isOidcCallback(path);
            await runAuth(
              Hooks.beforeCreation(
                path,
                oidc,
                data.emailVerified === true,
              ).pipe(Effect.provide(accounts)),
            );
            return oidc ? { data } : { data: { ...data, emailVerified: true } };
          },
          async after(created) {
            const home = await runAuth(afterCreation(created));
            if (home.kind === "failed") console.error(home.message);
          },
        },
        delete: {
          after: (removed) =>
            runAuth(
              check("remove account grants", () => {
                db.delete(grants)
                  .where(
                    and(
                      eq(grants.subjectType, "user"),
                      eq(grants.subjectId, removed.id),
                    ),
                  )
                  .run();
              }),
            ),
        },
        update: {
          after: (updated, context) =>
            runAuth(afterUpdate(updated, context?.path ?? undefined)),
        },
      },
    },
    plugins: [
      admin(),
      twoFactor({ issuer: "Nimbus" }),
      totpReplayGuard(),
      passkey({
        rpName: "Nimbus",
        rpID: publicOrigin.hostname,
        origin: publicOrigin.origin,
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
      }),
      ...oidcPlugins,
      nimbusSecurityEffects({
        appPasswords: drive,
        disconnect: disconnectMcpClients,
      }),
      // Append new plugins above this line. Audit observes final results, so it stays last.
      nimbusAudit(),
    ],
  });
}

/** Serves one /api/auth request, as the server's auth route does. */
export const handleAuthRequest = async (
  auth: { handler: (request: Request) => Promise<Response> },
  request: Request,
) => finishAuthResponse(request, await auth.handler(request));
