import { createHash } from "node:crypto";
import { McpScope } from "@nimbus/api/mcp-scope";
import { and, eq, isNull } from "drizzle-orm";
import { mcpGrants, mcpTokens } from "../../db/mcp-schema";
import { user } from "../../db/auth-schema";
import type { Database, OAuthContext } from "./context";
import {
  ACCESS_TOKEN_TTL_MS,
  hashToken,
  mintSecret,
  REFRESH_TOKEN_TTL_MS,
  TokenPrefix,
} from "./secrets";
export const s256 = (verifier: string) =>
  createHash("sha256").update(verifier, "ascii").digest("base64url");

export type Issued = {
  accessToken: string;
  refreshToken: string;
  scope: string;
};

/** A token row with its grant and account, the state every check needs. */
export async function loadToken(db: Database, secret: string) {
  const [row] = await db
    .select({
      hash: mcpTokens.hash,
      kind: mcpTokens.kind,
      scope: mcpTokens.scope,
      expiresAt: mcpTokens.expiresAt,
      consumedAt: mcpTokens.consumedAt,
      redirectUri: mcpTokens.redirectUri,
      codeChallenge: mcpTokens.codeChallenge,
      grantId: mcpGrants.id,
      userId: mcpGrants.userId,
      clientId: mcpGrants.clientId,
      revokedAt: mcpGrants.revokedAt,
      lastUsedAt: mcpGrants.lastUsedAt,
      usedAt: mcpTokens.usedAt,
      banned: user.banned,
    })
    .from(mcpTokens)
    .innerJoin(mcpGrants, eq(mcpGrants.id, mcpTokens.grantId))
    .innerJoin(user, eq(user.id, mcpGrants.userId))
    .where(eq(mcpTokens.hash, hashToken(secret)))
    .limit(1);
  return row ?? null;
}
export type TokenRow = NonNullable<Awaited<ReturnType<typeof loadToken>>>;

/** Revoke a grant; every code and token under it stops working because each use checks the grant. */
export const revokeGrant = (db: Database, grantId: string, now: number) =>
  db
    .update(mcpGrants)
    .set({ revokedAt: now })
    .where(and(eq(mcpGrants.id, grantId), isNull(mcpGrants.revokedAt)));

/**
 * Mark `row` used and issue a fresh token pair in one transaction. Null when a concurrent
 * request consumed it first. `scopes` narrow only the access token: the new refresh token
 * keeps the scope of the one presented (RFC 6749 section 6).
 */
export function rotate(
  ctx: OAuthContext,
  row: TokenRow,
  scopes: McpScope[],
): Issued | null {
  const now = ctx.now();
  const access = mintSecret(TokenPrefix.accessToken);
  const refresh = mintSecret(TokenPrefix.refreshToken);
  const scope = McpScope.format(scopes);
  // Synchronous, so the transaction commits exactly these statements.
  const committed = ctx.db.transaction((tx) => {
    const consumed = tx
      .update(mcpTokens)
      .set({ consumedAt: now })
      .where(and(eq(mcpTokens.hash, row.hash), isNull(mcpTokens.consumedAt)))
      .returning({ hash: mcpTokens.hash })
      .all();
    if (consumed.length !== 1) return false;
    tx.insert(mcpTokens)
      .values([
        {
          hash: access.hash,
          kind: "access_token",
          grantId: row.grantId,
          scope,
          expiresAt: now + ACCESS_TOKEN_TTL_MS,
          createdAt: now,
          parentHash: row.hash,
        },
        {
          hash: refresh.hash,
          kind: "refresh_token",
          grantId: row.grantId,
          scope: row.scope,
          expiresAt: now + REFRESH_TOKEN_TTL_MS,
          createdAt: now,
          parentHash: row.hash,
        },
      ])
      .run();
    return true;
  });
  return committed
    ? { accessToken: access.secret, refreshToken: refresh.secret, scope }
    : null;
}

/**
 * A client retrying a refresh whose answer it never received presents the rotated token
 * again. If nothing has used the tokens that rotation issued, they are replaced with a new
 * pair: the client gets working tokens, and anyone else who received the first answer is
 * cut off. Null when any of them was used: then two parties hold the refresh token.
 */
export function retryRotation(
  ctx: OAuthContext,
  row: TokenRow,
  scopes: McpScope[],
): Issued | null {
  const now = ctx.now();
  const access = mintSecret(TokenPrefix.accessToken);
  const refresh = mintSecret(TokenPrefix.refreshToken);
  const scope = McpScope.format(scopes);
  // Synchronous, so no request can use a successor between the check and the swap.
  const committed = ctx.db.transaction((tx) => {
    const successors = tx
      .select({ consumedAt: mcpTokens.consumedAt, usedAt: mcpTokens.usedAt })
      .from(mcpTokens)
      .where(eq(mcpTokens.parentHash, row.hash))
      .all();
    if (
      successors.length === 0 ||
      successors.some(
        (next) => next.consumedAt !== null || next.usedAt !== null,
      )
    )
      return false;
    tx.delete(mcpTokens).where(eq(mcpTokens.parentHash, row.hash)).run();
    tx.insert(mcpTokens)
      .values([
        {
          hash: access.hash,
          kind: "access_token",
          grantId: row.grantId,
          scope,
          expiresAt: now + ACCESS_TOKEN_TTL_MS,
          createdAt: now,
          parentHash: row.hash,
        },
        {
          hash: refresh.hash,
          kind: "refresh_token",
          grantId: row.grantId,
          scope: row.scope,
          expiresAt: now + REFRESH_TOKEN_TTL_MS,
          createdAt: now,
          parentHash: row.hash,
        },
      ])
      .run();
    return true;
  });
  return committed
    ? { accessToken: access.secret, refreshToken: refresh.secret, scope }
    : null;
}
