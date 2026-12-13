import * as Effect from "effect/Effect";
import type { McpFailure } from "../contracts/mcp";
import { mcpCall } from "./mcp";
import { recordAudit } from "@nimbus/api/audit";
import { McpScope } from "@nimbus/api/mcp-scope";
import { accountActor, clientTarget } from "../mcp/oauth/audit";
import { and, desc, eq, isNull } from "drizzle-orm";
import { user } from "../db/auth-schema";
import { mcpClients, mcpGrants } from "../db/mcp-schema";
import type { Database } from "../mcp/oauth/context";
import { revokeGrant } from "../mcp/oauth/token-store";

export type McpConnection = {
  id: string;
  clientName: string;
  scopes: McpScope[];
  connectedAt: number;
  lastUsedAt: number | null;
};

export const listConnectionsEffect = Effect.fn("McpOAuth.listConnections")(
  function* (
    db: Database,
    userId: string,
  ): Effect.fn.Return<McpConnection[], McpFailure> {
    const rows = yield* mcpCall("list MCP connections", () =>
      db
        .select({
          id: mcpGrants.id,
          clientName: mcpClients.clientName,
          scope: mcpGrants.scope,
          connectedAt: mcpGrants.createdAt,
          lastUsedAt: mcpGrants.lastUsedAt,
        })
        .from(mcpGrants)
        .innerJoin(mcpClients, eq(mcpClients.clientId, mcpGrants.clientId))
        .where(
          and(
            eq(mcpGrants.userId, userId),
            eq(mcpGrants.resource, "mcp"),
            isNull(mcpGrants.revokedAt),
          ),
        )
        .orderBy(desc(mcpGrants.createdAt)),
    );
    return rows.map(({ scope, ...row }) => ({
      ...row,
      scopes: McpScope.parse(scope).scopes,
    }));
  },
);

export const revokeConnectionEffect = Effect.fn("McpOAuth.revokeConnection")(
  function* (db: Database, userId: string, grantId: string, now: number) {
    const [grant] = yield* mcpCall("find owned MCP connection", () =>
      db
        .select({ id: mcpGrants.id, clientId: mcpGrants.clientId })
        .from(mcpGrants)
        .where(
          and(
            eq(mcpGrants.id, grantId),
            eq(mcpGrants.userId, userId),
            eq(mcpGrants.resource, "mcp"),
            isNull(mcpGrants.revokedAt),
          ),
        )
        .limit(1),
    );
    if (!grant) return false;
    yield* mcpCall("revoke MCP connection", () =>
      revokeGrant(db, grantId, now),
    );
    recordAudit({
      action: "mcp.client_disconnected",
      actor: yield* mcpCall("load MCP audit label", () =>
        accountActor(db, userId),
      ),
      target: yield* mcpCall("load MCP audit label", () =>
        clientTarget(db, grant.clientId),
      ),
      details: { by: "settings" },
    });
    return true;
  },
);

export const revokeUserConnectionsEffect = Effect.fn(
  "McpOAuth.revokeUserConnections",
)(function* (db: Database, userId: string, now: number, by: string) {
  const revoked = yield* mcpCall("revoke MCP connections", () =>
    db
      .update(mcpGrants)
      .set({ revokedAt: now })
      .where(
        and(
          eq(mcpGrants.userId, userId),
          eq(mcpGrants.resource, "mcp"),
          isNull(mcpGrants.revokedAt),
        ),
      )
      .returning({ clientId: mcpGrants.clientId }),
  );
  if (revoked.length === 0) return 0;
  const actor = yield* mcpCall("load MCP audit label", () =>
    accountActor(db, userId),
  );
  for (const grant of revoked)
    recordAudit({
      action: "mcp.client_disconnected",
      actor,
      target: yield* mcpCall("load MCP audit label", () =>
        clientTarget(db, grant.clientId),
      ),
      details: { by },
    });
  return revoked.length;
});

export const liveConnectionUserEffect = Effect.fn(
  "McpOAuth.liveConnectionUser",
)(function* (db: Database, grantId: string, scope: McpScope) {
  const [row] = yield* mcpCall("load active MCP connection", () =>
    db
      .select({
        userId: mcpGrants.userId,
        scope: mcpGrants.scope,
        revokedAt: mcpGrants.revokedAt,
        banned: user.banned,
      })
      .from(mcpGrants)
      .innerJoin(user, eq(user.id, mcpGrants.userId))
      .where(and(eq(mcpGrants.id, grantId), eq(mcpGrants.resource, "mcp")))
      .limit(1),
  );
  return row &&
    row.revokedAt === null &&
    !row.banned &&
    McpScope.parse(row.scope).scopes.includes(scope)
    ? row.userId
    : null;
});
