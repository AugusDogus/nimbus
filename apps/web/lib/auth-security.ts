import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sessionMiddleware,
} from "better-auth/api";
import encodeQR from "qr";
import { z } from "zod";
import { io } from "@nimbus/api/drive-runtime";
import * as Security from "../server/implementation/auth-security";
import { runAuth } from "./auth-runtime";
import type { DriveStore } from "@nimbus/api/drive-store";

/** Renders an otpauth URI as an opaque SVG data URL, so enrollment ships no QR encoder. */
export function totpQrCode(uri: string) {
  const svg = encodeQR(uri, "svg", {
    ecc: "medium",
    border: 4,
    optimize: true,
  }).replace(
    /^<svg([^>]*)>/,
    '<svg$1 shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/>',
  );
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const enableResult = z
  .object({ totpURI: z.string().startsWith("otpauth://totp/") })
  .loose();

/** A plain JSON object, not a Date or other class instance. */
const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** A session row: Better Auth returns these from get-session and the session lists. */
const isSession = (value: Record<string, unknown>) =>
  "token" in value && "userId" in value && "expiresAt" in value;

const omitToken = ({ token: _, ...rest }: Record<string, unknown>) => rest;

/**
 * `value` with every session token removed, or null when it holds none. The session cookie
 * is HttpOnly; returning the same token in JSON would hand it to any script on the page.
 * Sign-in and sign-up answers carry it as `token` beside `user`; session rows carry it too.
 */
export function withoutSessionTokens(
  value: unknown,
): Record<string, unknown> | unknown[] | null {
  const strip = (item: unknown, depth: number): unknown => {
    if (Array.isArray(item)) return item.map((entry) => strip(entry, depth));
    if (!isRecord(item) || depth > 2) return item;
    const record =
      isSession(item) || ("token" in item && "user" in item)
        ? omitToken(item)
        : item;
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [
        key,
        strip(entry, depth + 1),
      ]),
    );
  };
  const stripped = strip(value, 0);
  if (JSON.stringify(stripped) === JSON.stringify(value)) return null;
  return Array.isArray(stripped) || isRecord(stripped) ? stripped : null;
}

/**
 * What an administrator signed in as someone else may not do: change the account's
 * password, email, sign-in methods or sessions, or delete it. Administration is already
 * out of reach, because only members can be impersonated. App passwords and MCP
 * connections are refused where they are created (tRPC and the consent page).
 */
const refusedWhileImpersonating = new Set([
  "/change-password",
  "/set-password",
  "/change-email",
  "/delete-user",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/verify-totp",
  "/two-factor/generate-backup-codes",
  "/two-factor/view-backup-codes",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/nimbus/revoke-session",
]);

/**
 * Nimbus account-security endpoints that Better Auth does not provide:
 * revoking one of your sessions by ID (so session tokens never reach the browser),
 * and an administrator reset of every second factor and WebDAV app password for an account.
 */
export const nimbusSecurity = ({
  appPasswords,
  disconnectMcpClients,
}: {
  appPasswords: Pick<DriveStore, "listAppPasswords" | "removeAppPassword">;
  /** Revokes every MCP connection of an account; `by` names the action for the audit log. */
  disconnectMcpClients: (userId: string, by: string) => Promise<number>;
}) =>
  nimbusSecurityEffects({
    appPasswords,
    disconnect: (id, by) =>
      io("disconnect MCP clients", () => disconnectMcpClients(id, by)),
  });

export const nimbusSecurityEffects = (options: Security.SecurityOptions) =>
  ({
    id: "nimbus-security",
    endpoints: {
      revokeSessionById: createAuthEndpoint(
        "/nimbus/revoke-session",
        {
          method: "POST",
          body: z.object({ id: z.string().min(1).max(200) }),
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const current = ctx.context.session;
          await runAuth(
            Security.revokeSession(
              current.user,
              current.session.token,
              ctx.body.id,
              () =>
                ctx.context.adapter.findOne<{
                  token: string;
                  userAgent: string | null;
                }>({
                  model: "session",
                  where: [
                    { field: "id", value: ctx.body.id },
                    { field: "userId", value: current.user.id },
                  ],
                }),
              (token) => ctx.context.internalAdapter.deleteSession(token),
            ),
          );
          return ctx.json({ revoked: true });
        },
      ),
      resetSecondFactors: createAuthEndpoint(
        "/nimbus/admin/reset-second-factors",
        {
          method: "POST",
          body: z.object({ userId: z.string().min(1).max(200) }),
          use: [sessionMiddleware],
        },
        async (ctx) => {
          await runAuth(
            Security.resetFactors(
              ctx.context.session.user,
              ctx.body.userId,
              options,
              {
                find: () =>
                  ctx.context.internalAdapter.findUserById(ctx.body.userId),
                remove: (model, userId) =>
                  ctx.context.adapter.deleteMany({
                    model,
                    where: [{ field: "userId", value: userId }],
                  }),
                removeTrust: (userId) =>
                  ctx.context.adapter.deleteMany({
                    model: "verification",
                    where: [
                      {
                        field: "identifier",
                        value: "trust-device-",
                        operator: "starts_with",
                      },
                      { field: "value", value: userId },
                    ],
                  }),
                disable: (userId) =>
                  ctx.context.internalAdapter.updateUser(userId, {
                    twoFactorEnabled: false,
                  }),
                revokeSessions: (userId) =>
                  ctx.context.internalAdapter.deleteUserSessions(userId),
              },
            ),
          );
          return ctx.json({ reset: true });
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (context) =>
            refusedWhileImpersonating.has(context.path ?? ""),
          handler: createAuthMiddleware((ctx) =>
            runAuth(Security.checkImpersonation(() => getSessionFromCtx(ctx))),
          ),
        },
      ],
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            if (returned instanceof Response || returned instanceof APIError)
              return;
            const stripped = withoutSessionTokens(returned);
            if (stripped !== null) return ctx.json(stripped);
          }),
        },
        {
          matcher: (context) => Security.disconnectsMcp(context.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.context.returned instanceof APIError) return;
            await runAuth(
              Security.afterChange(
                options.disconnect,
                ctx.path,
                ctx.body,
                ctx.context.session?.user.id,
              ),
            );
          }),
        },
        {
          matcher: (context) => context.path === "/two-factor/enable",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = enableResult.safeParse(ctx.context.returned);
            if (!returned.success) return;
            return ctx.json({
              ...returned.data,
              qrCode: totpQrCode(returned.data.totpURI),
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
