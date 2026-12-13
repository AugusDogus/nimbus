import { RateLimiter } from "../../rate-limit";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { McpScope } from "@nimbus/api/mcp-scope";

import {
  OAUTH_CLIENT_AUTH_METHODS,
  type OAuthClientAuthMethod,
} from "../../db/mcp-schema";

import {
  errorResponse,
  protocolError,
  type Parsed,
  type ProtocolError,
} from "./http";
import { validateRedirectUri, validateWebUri } from "./redirect-uri";

export const DEFAULT_CLIENT_NAME = "MCP client";
const MAX_CLIENT_NAME_LENGTH = 200;
const MAX_REDIRECT_URIS = 10;
/** Clients register right before authorizing; a registration never approved is dropped after a day. */
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
/** At most this many registrations without an approval are stored; the oldest go first. */
export const MAX_UNUSED_CLIENTS = 1000;

export type OAuthClient = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  authMethod: OAuthClientAuthMethod;
  clientSecretHash: string | null;
  scopes: McpScope[];
};

export const newClientId = () => randomBytes(18).toString("base64url");
export const newClientSecret = () =>
  `nimbus_cs_${randomBytes(32).toString("base64url")}`;
export const hashSecret = (secret: string) =>
  createHash("sha256").update(secret, "utf8").digest("base64url");

export const constantTimeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

type Registration = {
  redirectUris: string[];
  clientName: string;
  authMethod: OAuthClientAuthMethod;
  scopes: McpScope[];
  clientUri: string | null;
};

const invalidMetadata = (description: string) =>
  protocolError(400, "invalid_client_metadata", description);
const isAuthMethod = (value: unknown): value is OAuthClientAuthMethod =>
  OAUTH_CLIENT_AUTH_METHODS.some((method) => method === value);

function checkList(
  body: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
  required: string | null,
) {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    return invalidMetadata(`${field} must be an array of strings.`);
  const unsupported = value.filter((item) => !allowed.includes(item));
  if (unsupported.length)
    return invalidMetadata(
      `${field} contains unsupported values (${unsupported.join(", ")}); supported: ${allowed.join(", ")}.`,
    );
  if (required !== null && !value.includes(required))
    return invalidMetadata(`${field} must include ${required}.`);
  return null;
}

/** Validate an RFC 7591 client metadata document. */
export function parseRegistration(
  body: Record<string, unknown>,
): Parsed<Registration> {
  const fail = (error: ProtocolError) => ({ ok: false as const, error });
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0)
    return fail(
      protocolError(
        400,
        "invalid_redirect_uri",
        "redirect_uris must be a non-empty array.",
      ),
    );
  if (uris.length > MAX_REDIRECT_URIS)
    return fail(
      protocolError(
        400,
        "invalid_redirect_uri",
        `At most ${MAX_REDIRECT_URIS} redirect_uris may be registered.`,
      ),
    );
  const redirectUris: string[] = [];
  for (const [index, uri] of uris.entries()) {
    const checked = validateRedirectUri(uri);
    if (!checked.ok)
      return fail(
        protocolError(
          400,
          "invalid_redirect_uri",
          `redirect_uris[${index}] is invalid: ${checked.reason}.`,
        ),
      );
    redirectUris.push(checked.value);
  }
  const rawName = body.client_name;
  if (rawName !== undefined && rawName !== null && typeof rawName !== "string")
    return fail(invalidMetadata("client_name must be a string."));
  const clientName =
    typeof rawName === "string" && rawName.trim() !== ""
      ? rawName.trim()
      : DEFAULT_CLIENT_NAME;
  if (clientName.length > MAX_CLIENT_NAME_LENGTH)
    return fail(
      invalidMetadata(
        `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters.`,
      ),
    );
  const authMethod = body.token_endpoint_auth_method ?? "none";
  if (!isAuthMethod(authMethod))
    return fail(
      invalidMetadata(
        `token_endpoint_auth_method must be one of ${OAUTH_CLIENT_AUTH_METHODS.join(", ")}.`,
      ),
    );
  const listError =
    checkList(
      body,
      "grant_types",
      ["authorization_code", "refresh_token"],
      "authorization_code",
    ) ?? checkList(body, "response_types", ["code"], null);
  if (listError) return fail(listError);
  const rawScope = body.scope;
  if (
    rawScope !== undefined &&
    rawScope !== null &&
    typeof rawScope !== "string"
  )
    return fail(invalidMetadata("scope must be a space-separated string."));
  // Unknown scopes (such as openid) are ignored; a client asking for none of ours may request all.
  const requested =
    typeof rawScope === "string" ? McpScope.parse(rawScope).scopes : [];
  let clientUri: string | null = null;
  if (body.client_uri !== undefined && body.client_uri !== null) {
    const checked = validateWebUri(body.client_uri);
    if (!checked.ok)
      return fail(invalidMetadata(`client_uri is invalid: ${checked.reason}.`));
    clientUri = checked.value;
  }
  return {
    ok: true,
    value: {
      redirectUris,
      clientName,
      authMethod,
      scopes: requested.length ? requested : [...McpScope.all],
      clientUri,
    },
  };
}

const tooManyRequests = (retryAfterSeconds: number) =>
  protocolError(
    429,
    "slow_down",
    `Too many requests. Nothing was registered or issued; retry after ${RateLimiter.seconds(retryAfterSeconds)}.`,
    {
      "Retry-After": String(retryAfterSeconds),
    },
  );
export const throttled = (retryAfterSeconds: number) =>
  errorResponse(tooManyRequests(retryAfterSeconds));

type Presented =
  | {
      method: "client_secret_basic" | "client_secret_post";
      clientId: string;
      secret: string;
    }
  | { method: "none"; clientId: string };

const basicChallenge = { "WWW-Authenticate": 'Basic realm="Nimbus"' };
export const invalidClient = (description: string, basic: boolean) =>
  protocolError(
    401,
    "invalid_client",
    description,
    basic ? basicChallenge : undefined,
  );

function decodeComponent(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

export function presentedCredentials(
  request: Request,
  form: ReadonlyMap<string, string>,
): Parsed<Presented | null> {
  const authorization = request.headers.get("authorization");
  const bodyClientId = form.get("client_id");
  if (authorization !== null && /^basic /i.test(authorization)) {
    const decoded = Buffer.from(
      authorization.slice(6).trim(),
      "base64",
    ).toString("utf8");
    const separator = decoded.indexOf(":");
    const clientId =
      separator > 0 ? decodeComponent(decoded.slice(0, separator)) : undefined;
    const secret =
      separator > 0 ? decodeComponent(decoded.slice(separator + 1)) : undefined;
    if (clientId === undefined || !secret)
      return {
        ok: false,
        error: invalidClient(
          "The Basic authorization header is malformed.",
          true,
        ),
      };
    if (form.has("client_secret"))
      return {
        ok: false,
        error: invalidClient(
          "Use only one client authentication method.",
          true,
        ),
      };
    if (bodyClientId !== undefined && bodyClientId !== clientId)
      return {
        ok: false,
        error: protocolError(
          400,
          "invalid_request",
          "client_id does not match the Basic credentials.",
        ),
      };
    return {
      ok: true,
      value: { method: "client_secret_basic", clientId, secret },
    };
  }
  if (bodyClientId === undefined) return { ok: true, value: null };
  const secret = form.get("client_secret");
  return {
    ok: true,
    value:
      secret === undefined
        ? { method: "none", clientId: bodyClientId }
        : { method: "client_secret_post", clientId: bodyClientId, secret },
  };
}

export const presentsCredentials = (
  request: Request,
  form: ReadonlyMap<string, string>,
) =>
  form.has("client_id") ||
  /^basic /i.test(request.headers.get("authorization") ?? "");
