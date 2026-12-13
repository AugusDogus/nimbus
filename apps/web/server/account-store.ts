import { and, asc, desc, eq, gt } from "drizzle-orm";
import { check, DriveFailure } from "@nimbus/api/drive-runtime";
import * as Effect from "effect/Effect";
import { listAuditEventsEffect, type AuditQuery } from "./audit-log";
import type { Database } from "./db";
import { passkey, session, user } from "./db/schema";
import { mcpResource, readMcpConfig } from "./mcp/config";
import { listConnectionsEffect } from "./mcp/oauth/connections";

export const makeAccountStore = (db: Database) => ({
  hasAccounts: check(
    "check for accounts",
    () => db.select({ id: user.id }).from(user).limit(1).get() !== undefined,
  ),
  twoFactorEnabled: (userId: string) =>
    check(
      "read two-factor setting",
      () =>
        db
          .select({ enabled: user.twoFactorEnabled })
          .from(user)
          .where(eq(user.id, userId))
          .get()?.enabled ?? false,
    ),
  sessions: (userId: string, now: number) =>
    check("read account sessions", () =>
      db
        .select({
          id: session.id,
          userAgent: session.userAgent,
          ipAddress: session.ipAddress,
          updatedAt: session.updatedAt,
        })
        .from(session)
        .where(
          and(eq(session.userId, userId), gt(session.expiresAt, new Date(now))),
        )
        .orderBy(desc(session.updatedAt))
        .all(),
    ),
  passkeys: (userId: string) =>
    check("read account passkeys", () =>
      db
        .select({
          id: passkey.id,
          name: passkey.name,
          createdAt: passkey.createdAt,
          deviceType: passkey.deviceType,
        })
        .from(passkey)
        .where(eq(passkey.userId, userId))
        .orderBy(desc(passkey.createdAt))
        .all(),
    ),
  mcpUrl: check("read MCP settings", () => {
    const config = readMcpConfig();
    return config.kind === "enabled" ? mcpResource(config.origin) : null;
  }),
  connections: (userId: string) =>
    listConnectionsEffect(db, userId).pipe(
      Effect.mapError(
        ({ cause }) =>
          new DriveFailure({ operation: "read MCP connections", cause }),
      ),
    ),
  audit: (query: AuditQuery) => listAuditEventsEffect(db, query),
  accounts: check("list audit accounts", () =>
    db
      .select({ id: user.id, email: user.email })
      .from(user)
      .orderBy(asc(user.email))
      .all(),
  ),
});
