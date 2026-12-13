import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { ConsentClaims } from "../../contracts/mcp";
import { McpScope } from "@nimbus/api/mcp-scope";
import { and, eq, gte, isNull } from "drizzle-orm";
import { mcpGrants, mcpTokens } from "../../db/mcp-schema";
import type { BrowserSession, OAuthContext } from "./context";
import { AUTHORIZATION_CODE_TTL_MS, mintSecret, TokenPrefix } from "./secrets";
/** A validated authorization request (RFC 6749 4.1.1 with PKCE and RFC 8707). */
export type AuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  scopes: McpScope[];
  state: string | null;
  codeChallenge: string;
  resource: string | null;
};

export const restart =
  "Nothing was shared. Return to the app you were connecting and start again.";

/* Consent tickets: CSRF protection for the consent form, bound to the browser
 * session and the exact request shown, signed with a key derived from
 * BETTER_AUTH_SECRET. Format: base64url(JSON) "." base64url(HMAC-SHA256). */

export const CONSENT_TICKET_TTL_MS = 10 * 60 * 1000;

const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(ConsentClaims),
);
const ticketMac = (secret: string, payload: string) =>
  createHmac(
    "sha256",
    new Uint8Array(
      hkdfSync(
        "sha256",
        secret,
        new Uint8Array(0),
        "nimbus/mcp-consent/v1",
        32,
      ),
    ),
  )
    .update(payload)
    .digest();

export function issueConsentTicket(
  ctx: Pick<OAuthContext, "secret" | "now">,
  session: BrowserSession,
  request: AuthorizationRequest,
) {
  const claims: ConsentClaims = {
    v: 1,
    sid: session.sessionId,
    uid: session.userId,
    exp: ctx.now() + CONSENT_TICKET_TTL_MS,
    req: { ...request, scope: McpScope.format(request.scopes) },
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${ticketMac(ctx.secret, payload).toString("base64url")}`;
}

type TicketCheck =
  | { ok: true; request: AuthorizationRequest; issuedAt: number }
  | { ok: false; message: string };

export function verifyConsentTicket(
  ctx: Pick<OAuthContext, "secret" | "now">,
  ticket: string,
  session: BrowserSession,
): TicketCheck {
  const expired = {
    ok: false as const,
    message: `This approval form is invalid or has expired. ${restart}`,
  };
  const [payload, signature, extra] = ticket.split(".");
  if (!payload || !signature || extra !== undefined) return expired;
  const presented = Buffer.from(signature, "base64url");
  const expected = ticketMac(ctx.secret, payload);
  if (
    presented.length !== expected.length ||
    !timingSafeEqual(presented, expected)
  )
    return expired;
  const parsed = decodeClaims(
    Buffer.from(payload, "base64url").toString("utf8"),
  );
  if (Option.isNone(parsed) || parsed.value.exp <= ctx.now()) return expired;
  if (
    parsed.value.sid !== session.sessionId ||
    parsed.value.uid !== session.userId
  )
    return {
      ok: false,
      message: `This approval form belongs to a different sign-in session. ${restart}`,
    };
  const { scope, ...request } = parsed.value.req;
  return {
    ok: true,
    request: { ...request, scopes: McpScope.parse(scope).scopes },
    issuedAt: parsed.value.exp - CONSENT_TICKET_TTL_MS,
  };
}

/**
 * A code for an approval, or null when this user approved the client since `ticketIssuedAt`
 * (the same millisecond counts, so ties refuse): every approval creates a grant and grants
 * are never deleted, so a resubmitted or replayed form cannot issue a second code, and an
 * older form for the same app cannot replace the approval made since it was shown.
 */
export function issueCode(
  ctx: OAuthContext,
  session: BrowserSession,
  request: AuthorizationRequest,
  scopes: McpScope[],
  ticketIssuedAt: number,
) {
  const now = ctx.now();
  const grantId = randomUUID();
  const code = mintSecret(TokenPrefix.authorizationCode);
  const scope = McpScope.format(scopes);
  // One synchronous transaction: the check and the three statements commit together.
  return ctx.db.transaction((tx) => {
    const newer = tx
      .select({ id: mcpGrants.id })
      .from(mcpGrants)
      .where(
        and(
          eq(mcpGrants.userId, session.userId),
          eq(mcpGrants.clientId, request.clientId),
          gte(mcpGrants.createdAt, ticketIssuedAt),
        ),
      )
      .get();
    if (newer) return null;
    // Reconnecting the same app replaces its previous approval, so Settings lists one entry per app.
    tx.update(mcpGrants)
      .set({ revokedAt: now })
      .where(
        and(
          eq(mcpGrants.userId, session.userId),
          eq(mcpGrants.clientId, request.clientId),
          isNull(mcpGrants.revokedAt),
        ),
      )
      .run();
    tx.insert(mcpGrants)
      .values({
        id: grantId,
        userId: session.userId,
        clientId: request.clientId,
        scope,
        createdAt: now,
      })
      .run();
    tx.insert(mcpTokens)
      .values({
        hash: code.hash,
        kind: "authorization_code",
        grantId,
        scope,
        expiresAt: now + AUTHORIZATION_CODE_TTL_MS,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
        createdAt: now,
      })
      .run();
    return code.secret;
  });
}
