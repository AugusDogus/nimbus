import * as Effect from "effect/Effect";
import type { McpFailure } from "../contracts/mcp";
import { McpOAuth, mcpCall, mcpCheck } from "./mcp";
import { authenticateClientEffect } from "./mcp-clients";
import {
  loadToken,
  revokeGrant,
  retryRotation,
  rotate,
  s256,
  type TokenRow,
  type Issued,
} from "../mcp/oauth/token-store";
import { recordAudit } from "@nimbus/api/audit";
import { clientTarget } from "../mcp/oauth/audit";

import { McpScope } from "@nimbus/api/mcp-scope";
import { eq, lt } from "drizzle-orm";
import { mcpGrants, mcpTokens } from "../db/mcp-schema";

import { mcpResource } from "../mcp/config";
import { clientAddress, hit } from "../mcp/throttle";
import {
  constantTimeEqual,
  presentsCredentials,
  throttled,
  type OAuthClient,
} from "../mcp/oauth/client-metadata";
import type { OAuthContext } from "../mcp/oauth/context";
import {
  corsHeaders,
  errorResponse,
  json,
  protocolError,
  readFormEffect,
  type ProtocolError,
} from "../mcp/oauth/http";
import {
  ACCESS_TOKEN_TTL_MS,
  AUTHORIZATION_CODE_REPLAY_WINDOW_MS,
  REFRESH_REUSE_GRACE_MS,
  TokenPrefix,
} from "../mcp/oauth/secrets";

const invalidGrant = (description: string) =>
  protocolError(400, "invalid_grant", description);
const invalidRequest = (description: string) =>
  protocolError(400, "invalid_request", description);
const codeVerifier = /^[A-Za-z0-9\-._~]{43,128}$/;
type Exchange =
  | { ok: true; value: Issued }
  | { ok: false; error: ProtocolError };

function liveGrantError(
  row: TokenRow,
  client: OAuthClient,
  now: number,
  what: string,
): ProtocolError | null {
  if (row.expiresAt <= now) return invalidGrant(`The ${what} has expired.`);
  if (row.clientId !== client.clientId)
    return invalidGrant(`The ${what} was issued to a different client.`);
  if (row.revokedAt !== null)
    return invalidGrant(
      "This connection was revoked in Nimbus. Authorize the client again.",
    );
  if (row.banned)
    return invalidGrant(
      "This Nimbus account is disabled. Ask a Nimbus administrator to restore access.",
    );
  return null;
}

const exchangeCode = Effect.fn("McpOAuth.exchangeCode")(function* (
  client: OAuthClient,
  form: ReadonlyMap<string, string>,
): Effect.fn.Return<Exchange, McpFailure, McpOAuth> {
  const ctx = yield* McpOAuth;
  const code = form.get("code");
  const redirectUri = form.get("redirect_uri");
  const verifier = form.get("code_verifier");
  if (code === undefined)
    return { ok: false, error: invalidRequest("code is required.") };
  if (redirectUri === undefined)
    return { ok: false, error: invalidRequest("redirect_uri is required.") };
  if (verifier === undefined)
    return {
      ok: false,
      error: invalidRequest("code_verifier is required (PKCE)."),
    };
  const now = ctx.now();
  const row = code.startsWith(TokenPrefix.authorizationCode)
    ? yield* mcpCall("load MCP token", () => loadToken(ctx.db, code))
    : null;
  if (!row || row.kind !== "authorization_code")
    return {
      ok: false,
      error: invalidGrant("The authorization code is invalid."),
    };
  if (row.consumedAt !== null) {
    if (
      row.clientId === client.clientId &&
      now - row.consumedAt <= AUTHORIZATION_CODE_REPLAY_WINDOW_MS
    ) {
      yield* mcpCall("revoke MCP grant", () =>
        revokeGrant(ctx.db, row.grantId, now),
      );
      return {
        ok: false,
        error: invalidGrant(
          "The authorization code was already used, so this connection was revoked to protect the account. Authorize the client again.",
        ),
      };
    }
    return {
      ok: false,
      error: invalidGrant(
        "The authorization code was already used. Start the authorization again.",
      ),
    };
  }
  const live = liveGrantError(row, client, now, "authorization code");
  if (live) return { ok: false, error: live };
  if (row.redirectUri !== redirectUri)
    return {
      ok: false,
      error: invalidGrant(
        "redirect_uri does not match the authorization request.",
      ),
    };
  if (
    row.codeChallenge === null ||
    !codeVerifier.test(verifier) ||
    !constantTimeEqual(s256(verifier), row.codeChallenge)
  )
    return {
      ok: false,
      error: invalidGrant(
        "PKCE verification failed: code_verifier does not match code_challenge.",
      ),
    };
  const resource = form.get("resource");
  if (resource !== undefined && resource !== mcpResource(ctx.origin))
    return {
      ok: false,
      error: protocolError(
        400,
        "invalid_target",
        `resource must be ${mcpResource(ctx.origin)}.`,
      ),
    };
  const issued = yield* mcpCheck("exchange MCP authorization code", () =>
    rotate(ctx, row, McpScope.parse(row.scope).scopes),
  );
  if (issued) return { ok: true, value: issued };
  yield* mcpCall("revoke MCP grant", () =>
    revokeGrant(ctx.db, row.grantId, now),
  );
  return {
    ok: false,
    error: invalidGrant(
      "The authorization code was used twice at once, so this connection was revoked. Authorize the client again.",
    ),
  };
});

const refresh = Effect.fn("McpOAuth.refresh")(function* (
  client: OAuthClient,
  form: ReadonlyMap<string, string>,
): Effect.fn.Return<Exchange, McpFailure, McpOAuth> {
  const ctx = yield* McpOAuth;
  const token = form.get("refresh_token");
  if (token === undefined)
    return { ok: false, error: invalidRequest("refresh_token is required.") };
  const now = ctx.now();
  const row = token.startsWith(TokenPrefix.refreshToken)
    ? yield* mcpCall("load MCP token", () => loadToken(ctx.db, token))
    : null;
  if (!row || row.kind !== "refresh_token")
    return { ok: false, error: invalidGrant("The refresh token is invalid.") };
  const reused = Effect.fn("McpOAuth.revokeReusedToken")(function* () {
    yield* mcpCall("revoke MCP grant", () =>
      revokeGrant(ctx.db, row.grantId, now),
    );
    return {
      ok: false,
      error: invalidGrant(
        "This refresh token was already used, so this connection was revoked to protect the account. Authorize the client again.",
      ),
    } as const;
  });
  if (row.consumedAt !== null) {
    if (row.clientId !== client.clientId)
      return {
        ok: false,
        error: invalidGrant(
          "The refresh token was already used. Use the newest one.",
        ),
      };
    if (now - row.consumedAt > REFRESH_REUSE_GRACE_MS) return yield* reused();
  }
  const live = liveGrantError(row, client, now, "refresh token");
  if (live) return { ok: false, error: live };
  const resource = form.get("resource");
  if (resource !== undefined && resource !== mcpResource(ctx.origin))
    return {
      ok: false,
      error: protocolError(
        400,
        "invalid_target",
        `resource must be ${mcpResource(ctx.origin)}.`,
      ),
    };
  const granted = McpScope.parse(row.scope).scopes;
  let scopes = granted;
  const requested = form.get("scope");
  if (requested !== undefined) {
    const parsed = McpScope.parse(requested);
    if (
      parsed.unknown.length ||
      !parsed.scopes.length ||
      !McpScope.includesAll(granted, parsed.scopes)
    )
      return {
        ok: false,
        error: protocolError(
          400,
          "invalid_scope",
          `scope may only narrow the granted scopes (${McpScope.format(granted)}).`,
        ),
      };
    scopes = parsed.scopes;
  }
  if (row.consumedAt === null) {
    const issued = yield* mcpCheck("rotate MCP refresh token", () =>
      rotate(ctx, row, scopes),
    );
    if (issued) return { ok: true, value: issued };
  }
  const retried = yield* mcpCheck("retry MCP token rotation", () =>
    retryRotation(ctx, row, scopes),
  );
  return retried ? { ok: true, value: retried } : yield* reused();
});

export const handleToken = Effect.fn("McpOAuth.handleToken")(function* (
  request: Request,
) {
  const ctx = yield* McpOAuth;
  const address = clientAddress(request);
  const perAddress = hit(
    [{ key: `token:${address}`, rule: "tokenPerAddress" }],
    ctx.now(),
  );
  if (!perAddress.allowed) return throttled(perAddress.retryAfterSeconds);
  const form = yield* readFormEffect(request);
  if (!form.ok) return errorResponse(form.error);
  const client = yield* authenticateClientEffect(ctx.db, request, form.value);
  if (!client.ok) {
    recordAudit({
      action: "mcp.token_failed",
      actor: { type: "anonymous", label: "MCP client" },
      details: {
        error: client.error.error,
        grantType: form.value.get("grant_type") ?? null,
      },
    });
    return errorResponse(client.error);
  }
  const perClient = hit(
    [
      {
        key: `token:${client.value.clientId}:${address}`,
        rule: "tokenPerClient",
      },
    ],
    ctx.now(),
  );
  if (!perClient.allowed) return throttled(perClient.retryAfterSeconds);
  const grantType = form.value.get("grant_type");
  const result: Exchange =
    grantType === "authorization_code"
      ? yield* exchangeCode(client.value, form.value)
      : grantType === "refresh_token"
        ? yield* refresh(client.value, form.value)
        : {
            ok: false,
            error:
              grantType === undefined
                ? invalidRequest("grant_type is required.")
                : protocolError(
                    400,
                    "unsupported_grant_type",
                    "Supported grant types: authorization_code, refresh_token.",
                  ),
          };
  yield* mcpCall("prune expired MCP tokens", () =>
    ctx.db
      .delete(mcpTokens)
      .where(
        lt(
          mcpTokens.expiresAt,
          ctx.now() - AUTHORIZATION_CODE_REPLAY_WINDOW_MS,
        ),
      ),
  );
  if (!result.ok) {
    recordAudit({
      action: "mcp.token_failed",
      actor: { type: "anonymous", label: "MCP client" },
      target: yield* mcpCall("load MCP audit label", () =>
        clientTarget(ctx.db, client.value.clientId),
      ),
      details: { error: result.error.error, grantType: grantType ?? null },
    });
    return errorResponse(result.error);
  }
  return json({
    access_token: result.value.accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_MS / 1000,
    refresh_token: result.value.refreshToken,
    scope: result.value.scope,
  });
});

export const handleRevoke = Effect.fn("McpOAuth.handleRevoke")(function* (
  request: Request,
) {
  const ctx = yield* McpOAuth;
  const form = yield* readFormEffect(request);
  if (!form.ok) return errorResponse(form.error);
  const token = form.value.get("token");
  if (token === undefined)
    return errorResponse(invalidRequest("token is required."));
  let clientId: string | null = null;
  if (presentsCredentials(request, form.value)) {
    const client = yield* authenticateClientEffect(ctx.db, request, form.value);
    if (!client.ok) return errorResponse(client.error);
    clientId = client.value.clientId;
  }
  const row = yield* mcpCall("load MCP token", () => loadToken(ctx.db, token));
  if (
    row &&
    (row.kind === "access_token" || row.kind === "refresh_token") &&
    (clientId === null || row.clientId === clientId)
  ) {
    yield* mcpCall("revoke MCP grant", () =>
      revokeGrant(ctx.db, row.grantId, ctx.now()),
    );
    if (row.revokedAt === null)
      recordAudit({
        action: "mcp.client_disconnected",
        actor: { type: "anonymous", label: "MCP client" },
        target: yield* mcpCall("load MCP audit label", () =>
          clientTarget(ctx.db, row.clientId),
        ),
        details: { account: row.userId, by: "client" },
      });
  }
  return new Response(null, {
    status: 200,
    headers: { ...corsHeaders, "Cache-Control": "no-store" },
  });
});

export type BearerAuth =
  | {
      kind: "authenticated";
      userId: string;
      grantId: string;
      clientId: string;
      scopes: McpScope[];
    }
  | { kind: "missing" }
  | { kind: "rejected"; message: string };

const LAST_USED_RESOLUTION_MS = 60 * 1000;

export const authenticateBearer = Effect.fn("McpOAuth.authenticateBearer")(
  function* (
    ctx: Pick<OAuthContext, "db" | "now">,
    request: Request,
  ): Effect.fn.Return<BearerAuth, McpFailure> {
    const header = request.headers.get("authorization");
    if (header === null) return { kind: "missing" };
    const token = /^Bearer +(\S+)\s*$/i.exec(header)?.[1];
    if (!token?.startsWith(TokenPrefix.accessToken))
      return {
        kind: "rejected",
        message:
          "The access token is not a Nimbus MCP access token. Authorize the client again.",
      };
    const row = yield* mcpCall("load MCP token", () =>
      loadToken(ctx.db, token),
    );
    const now = ctx.now();
    if (!row || row.kind !== "access_token")
      return {
        kind: "rejected",
        message:
          "The access token is invalid. Refresh it or authorize the client again.",
      };
    if (row.expiresAt <= now)
      return {
        kind: "rejected",
        message:
          "The access token has expired. Refresh it with the refresh token.",
      };
    if (row.revokedAt !== null)
      return {
        kind: "rejected",
        message:
          "This connection was revoked in Nimbus. Authorize the client again.",
      };
    if (row.banned)
      return {
        kind: "rejected",
        message:
          "This Nimbus account is disabled. Ask a Nimbus administrator to restore access.",
      };
    if (row.usedAt === null)
      yield* mcpCall("record MCP token use", () =>
        ctx.db
          .update(mcpTokens)
          .set({ usedAt: now })
          .where(eq(mcpTokens.hash, row.hash)),
      );
    if (
      row.lastUsedAt === null ||
      row.lastUsedAt <= now - LAST_USED_RESOLUTION_MS
    )
      yield* mcpCall("record MCP grant use", () =>
        ctx.db
          .update(mcpGrants)
          .set({ lastUsedAt: now })
          .where(eq(mcpGrants.id, row.grantId)),
      );
    return {
      kind: "authenticated",
      userId: row.userId,
      grantId: row.grantId,
      clientId: row.clientId,
      scopes: McpScope.parse(row.scope).scopes,
    };
  },
);
