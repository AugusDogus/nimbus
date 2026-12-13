import * as Effect from "effect/Effect";
import type { McpFailure } from "../contracts/mcp";
import { McpOAuth, mcpCall, mcpCheck, session as getSession } from "./mcp";
import { findClientEffect } from "./mcp-clients";
import {
  restart,
  issueCode,
  issueConsentTicket,
  verifyConsentTicket,
  type AuthorizationRequest,
} from "../mcp/oauth/consent";
import type { OAuthClient } from "../mcp/oauth/client-metadata";
import { recordAudit } from "@nimbus/api/audit";
import { accountActor, clientTarget } from "../mcp/oauth/audit";
import { McpScope } from "@nimbus/api/mcp-scope";
import { mcpResource } from "../mcp/config";
import type { OAuthContext } from "../mcp/oauth/context";
import { htmlError, readBodyEffect, seeOther } from "../mcp/oauth/http";
export type Validation =
  | { kind: "valid"; request: AuthorizationRequest; client: OAuthClient }
  | { kind: "untrusted"; message: string }
  | {
      kind: "invalid";
      redirectUri: string;
      state: string | null;
      error: string;
      description: string;
    };

const MAX_STATE_LENGTH = 2048;
const s256Challenge = /^[A-Za-z0-9_-]{43}$/;
export const validateAuthorization = Effect.fn(
  "McpOAuth.validateAuthorization",
)(function* (
  params: URLSearchParams,
): Effect.fn.Return<Validation, McpFailure, McpOAuth> {
  const ctx = yield* McpOAuth;
  const clientIds = params.getAll("client_id");
  const redirectUris = params.getAll("redirect_uri");
  const clientId = clientIds[0];
  if (clientIds.length !== 1 || !clientId)
    return {
      kind: "untrusted",
      message: `This request does not name exactly one app (client_id). ${restart}`,
    };
  const client = yield* findClientEffect(ctx.db, clientId);
  if (!client)
    return {
      kind: "untrusted",
      message: `The app requesting access is not registered with this Nimbus server. ${restart}`,
    };
  const requestedRedirect = redirectUris[0];
  if (redirectUris.length !== 1 || requestedRedirect === undefined)
    return {
      kind: "untrusted",
      message: `This request must include exactly one redirect_uri. ${restart}`,
    };
  const redirectUri = client.redirectUris.find(
    (uri) => uri === requestedRedirect,
  );
  if (redirectUri === undefined)
    return {
      kind: "untrusted",
      message: `The redirect_uri does not exactly match one this app registered, so Nimbus will not send you there. ${restart}`,
    };
  const rawState = params.getAll("state");
  const state = rawState.length === 1 && rawState[0] ? rawState[0] : null;
  const invalid = (error: string, description: string): Validation => ({
    kind: "invalid",
    redirectUri,
    state: state !== null && state.length <= MAX_STATE_LENGTH ? state : null,
    error,
    description,
  });
  for (const key of new Set(params.keys()))
    if (params.getAll(key).length > 1)
      return invalid(
        "invalid_request",
        `The "${key}" parameter must not be repeated.`,
      );
  if (state !== null && state.length > MAX_STATE_LENGTH)
    return invalid(
      "invalid_request",
      `state must be at most ${MAX_STATE_LENGTH} characters.`,
    );
  const responseType = params.get("response_type");
  if (!responseType)
    return invalid("invalid_request", "response_type is required (use code).");
  if (responseType !== "code")
    return invalid(
      "unsupported_response_type",
      "Only response_type=code is supported.",
    );
  const codeChallenge = params.get("code_challenge");
  if (!codeChallenge)
    return invalid(
      "invalid_request",
      "PKCE is required: send code_challenge with code_challenge_method=S256.",
    );
  if (params.get("code_challenge_method") !== "S256")
    return invalid(
      "invalid_request",
      "code_challenge_method must be S256 (plain is not supported).",
    );
  if (!s256Challenge.test(codeChallenge))
    return invalid(
      "invalid_request",
      "code_challenge must be the 43-character base64url SHA-256 of the code verifier.",
    );
  const resource = params.get("resource");
  if (resource !== null && resource !== mcpResource(ctx.origin))
    return invalid(
      "invalid_target",
      `resource must be ${mcpResource(ctx.origin)}.`,
    );
  const scopeParam = params.get("scope");
  const requested = scopeParam?.trim()
    ? McpScope.parse(scopeParam).scopes
    : client.scopes;
  const scopes = McpScope.intersect(requested, client.scopes);
  if (!scopes.length)
    return invalid(
      "invalid_scope",
      `None of the requested scopes are available to this app; supported: ${McpScope.format(client.scopes)}.`,
    );
  return {
    kind: "valid",
    client,
    request: {
      clientId: client.clientId,
      redirectUri,
      scopes,
      state,
      codeChallenge,
      resource,
    },
  };
});

export function authorizationParams(request: AuthorizationRequest) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    scope: McpScope.format(request.scopes),
    code_challenge: request.codeChallenge,
    code_challenge_method: "S256",
  });
  if (request.state !== null) params.set("state", request.state);
  if (request.resource !== null) params.set("resource", request.resource);
  return params;
}

export function clientRedirect(
  ctx: Pick<OAuthContext, "origin">,
  redirectUri: string,
  params: Record<string, string | null>,
) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value);
  url.searchParams.set("iss", ctx.origin);
  return url.toString();
}

export const signInUrl = (returnTo: string) =>
  `/login?${new URLSearchParams({ callbackURL: returnTo })}`;

export const handleAuthorize = Effect.fn("McpOAuth.handleAuthorize")(function* (
  request: Request,
) {
  const url = new URL(request.url);
  const validation = yield* validateAuthorization(url.searchParams);
  if (validation.kind !== "valid")
    return htmlError(
      400,
      "Cannot connect this app",
      validationMessage(validation),
    );
  const session = yield* getSession(request.headers);
  const consent = `/oauth/consent?${authorizationParams(validation.request)}`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: session ? consent : signInUrl(consent),
      "Cache-Control": "no-store",
    },
  });
});

export const validationMessage = (
  validation: Exclude<Validation, { kind: "valid" }>,
) =>
  validation.kind === "untrusted"
    ? validation.message
    : `This authorization request is invalid (${validation.error}): ${validation.description} ${restart}`;

export type ConsentView =
  | { kind: "invalid"; message: string }
  | { kind: "sign_in"; url: string }
  | {
      kind: "ready";
      clientName: string;
      redirectTarget: string;
      scopes: McpScope[];
      ticket: string;
    };

export function redirectTarget(redirectUri: string) {
  const url = new URL(redirectUri);
  return url.host !== "" ? url.host : url.protocol;
}

const impersonationRefused =
  "An administrator signed in as this person cannot connect AI clients to their account. Stop impersonating, or ask them to connect the client themselves. Nothing was shared.";

export const loadConsent = Effect.fn("McpOAuth.loadConsent")(function* (
  params: URLSearchParams,
  headers: Headers,
): Effect.fn.Return<ConsentView, McpFailure, McpOAuth> {
  const ctx = yield* McpOAuth;
  const validation = yield* validateAuthorization(params);
  if (validation.kind !== "valid")
    return { kind: "invalid", message: validationMessage(validation) };
  const session = yield* getSession(headers);
  if (!session)
    return {
      kind: "sign_in",
      url: signInUrl(
        `/oauth/consent?${authorizationParams(validation.request)}`,
      ),
    };
  if (session.impersonatedBy !== null)
    return { kind: "invalid", message: impersonationRefused };
  return {
    kind: "ready",
    clientName: validation.client.clientName,
    redirectTarget: redirectTarget(validation.request.redirectUri),
    scopes: validation.request.scopes,
    ticket: yield* mcpCheck("sign MCP consent ticket", () =>
      issueConsentTicket(ctx, session, validation.request),
    ),
  };
});

export const optionalScopeFields: Partial<Record<McpScope, string>> = {
  "files:write": "allow_write",
  "files:share": "allow_share",
};

export const decideConsent = Effect.fn("McpOAuth.decideConsent")(function* (
  request: Request,
) {
  const ctx = yield* McpOAuth;
  if (request.headers.get("origin") !== ctx.origin)
    return htmlError(
      403,
      "Request blocked",
      "This approval did not come from the Nimbus consent page. Nothing was shared.",
    );
  const body = yield* readBodyEffect(request);
  if (!body.ok)
    return htmlError(
      body.error.status,
      "Cannot process approval",
      `The approval form ${body.error.status === 413 ? "is too large" : "could not be read"}. ${restart}`,
    );
  const form = new URLSearchParams(body.value);
  const ticket = form.get("ticket");
  const decision = form.get("decision");
  if (!ticket || (decision !== "approve" && decision !== "deny"))
    return htmlError(
      400,
      "Cannot process approval",
      `The approval form is incomplete. ${restart}`,
    );
  const session = yield* getSession(request.headers);
  if (!session)
    return htmlError(
      401,
      "Signed out",
      `Your Nimbus session ended before you decided. ${restart}`,
    );
  if (session.impersonatedBy !== null)
    return htmlError(403, "Cannot connect this app", impersonationRefused);
  const checked = yield* mcpCheck("verify MCP consent ticket", () =>
    verifyConsentTicket(ctx, ticket, session),
  );
  if (!checked.ok) return htmlError(400, "Approval expired", checked.message);
  const validation = yield* validateAuthorization(
    authorizationParams(checked.request),
  );
  if (validation.kind === "untrusted")
    return htmlError(400, "Cannot connect this app", validation.message);
  if (validation.kind === "invalid")
    return seeOther(
      clientRedirect(ctx, validation.redirectUri, {
        error: validation.error,
        error_description: validation.description,
        state: validation.state,
      }),
    );
  const authorization = validation.request;
  if (decision === "deny")
    return seeOther(
      clientRedirect(ctx, authorization.redirectUri, {
        error: "access_denied",
        error_description: "The user denied access.",
        state: authorization.state,
      }),
    );
  const scopes = authorization.scopes.filter((scope) => {
    const field = optionalScopeFields[scope];
    return field === undefined || form.get(field) === "on";
  });
  if (!scopes.length)
    return seeOther(
      clientRedirect(ctx, authorization.redirectUri, {
        error: "access_denied",
        error_description: "The user approved no permissions.",
        state: authorization.state,
      }),
    );
  const code = yield* mcpCheck("issue authorization code", () =>
    issueCode(ctx, session, authorization, scopes, checked.issuedAt),
  );
  if (code === null)
    return htmlError(
      409,
      "Already approved",
      "You approved this app after this form was shown, so Nimbus did not approve it again. That connection is unchanged. If the app did not finish connecting, return to it and start again.",
    );
  recordAudit({
    action: "mcp.client_approved",
    actor: yield* mcpCall("load MCP audit label", () =>
      accountActor(ctx.db, session.userId),
    ),
    target: yield* mcpCall("load MCP audit label", () =>
      clientTarget(ctx.db, authorization.clientId),
    ),
    details: { scope: McpScope.format(scopes) },
  });
  return seeOther(
    clientRedirect(ctx, authorization.redirectUri, {
      code,
      state: authorization.state,
    }),
  );
});
