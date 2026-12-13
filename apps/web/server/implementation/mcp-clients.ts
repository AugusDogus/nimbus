import * as Effect from "effect/Effect";
import { McpFailure } from "../contracts/mcp";
import * as Schema from "effect/Schema";
import { McpOAuth, mcpCall } from "./mcp";
import {
  newClientId,
  newClientSecret,
  parseRegistration,
  throttled,
  hashSecret,
  constantTimeEqual,
  invalidClient,
  presentedCredentials,
  UNUSED_CLIENT_TTL_MS,
  MAX_UNUSED_CLIENTS,
  type OAuthClient,
} from "../mcp/oauth/client-metadata";
import { McpScope } from "@nimbus/api/mcp-scope";
import { and, asc, count, eq, inArray, lt, notExists } from "drizzle-orm";

import { mcpClients, mcpGrants } from "../db/mcp-schema";
import type { Database } from "../mcp/oauth/context";
import {
  errorResponse,
  json,
  readJsonObjectEffect,
  type Parsed,
} from "../mcp/oauth/http";
import { clientAddress, clientNetwork, hit } from "../mcp/throttle";

export const registerClientEffect = Effect.fn("McpOAuth.registerClient")(
  function* (request: Request) {
    const ctx = yield* McpOAuth;
    const now = ctx.now();
    const perAddress = hit(
      [
        {
          key: `register:${clientAddress(request)}`,
          rule: "registerPerAddress",
        },
        {
          key: `register:${clientNetwork(request)}`,
          rule: "registerPerNetwork",
        },
      ],
      now,
    );
    if (!perAddress.allowed) return throttled(perAddress.retryAfterSeconds);
    const body = yield* readJsonObjectEffect(request);
    if (!body.ok) return errorResponse(body.error);
    const parsed = parseRegistration(body.value);
    if (!parsed.ok) return errorResponse(parsed.error);
    const registration = parsed.value;
    const clientId = newClientId();
    const clientSecret =
      registration.authMethod === "none" ? null : newClientSecret();
    const scope = McpScope.format(registration.scopes);
    yield* mcpCall("register MCP client", () =>
      ctx.db.insert(mcpClients).values({
        clientId,
        clientName: registration.clientName,
        redirectUrisJson: JSON.stringify(registration.redirectUris),
        tokenEndpointAuthMethod: registration.authMethod,
        clientSecretHash:
          clientSecret === null ? null : hashSecret(clientSecret),
        scope,
        clientUri: registration.clientUri,
        createdAt: now,
      }),
    );
    yield* mcpCall("prune expired MCP clients", () =>
      ctx.db
        .delete(mcpClients)
        .where(
          and(
            lt(mcpClients.createdAt, now - UNUSED_CLIENT_TTL_MS),
            notExists(
              ctx.db
                .select({ id: mcpGrants.id })
                .from(mcpGrants)
                .where(eq(mcpGrants.clientId, mcpClients.clientId)),
            ),
          ),
        ),
    );
    const unused = notExists(
      ctx.db
        .select({ id: mcpGrants.id })
        .from(mcpGrants)
        .where(eq(mcpGrants.clientId, mcpClients.clientId)),
    );
    const [stored] = yield* mcpCall("count unused MCP clients", () =>
      ctx.db.select({ count: count() }).from(mcpClients).where(unused),
    );
    const excess = (stored?.count ?? 0) - MAX_UNUSED_CLIENTS;
    if (excess > 0) {
      const oldest = yield* mcpCall("find oldest unused MCP clients", () =>
        ctx.db
          .select({ clientId: mcpClients.clientId })
          .from(mcpClients)
          .where(unused)
          .orderBy(asc(mcpClients.createdAt), asc(mcpClients.clientId))
          .limit(excess),
      );
      yield* mcpCall("prune excess MCP clients", () =>
        ctx.db.delete(mcpClients).where(
          and(
            inArray(
              mcpClients.clientId,
              oldest.map((row) => row.clientId),
            ),
            unused,
          ),
        ),
      );
    }
    return json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(now / 1000),
        client_secret: clientSecret ?? undefined,
        client_secret_expires_at: clientSecret === null ? undefined : 0,
        client_name: registration.clientName,
        redirect_uris: registration.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: registration.authMethod,
        scope,
        client_uri: registration.clientUri ?? undefined,
      },
      { status: 201 },
    );
  },
);

const decodeRedirectUris = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.mutable(Schema.Array(Schema.String))),
);

export const findClientEffect = Effect.fn("McpOAuth.findClient")(function* (
  db: Database,
  clientId: string,
): Effect.fn.Return<OAuthClient | null, McpFailure> {
  const [row] = yield* mcpCall("load registered MCP client", () =>
    db
      .select()
      .from(mcpClients)
      .where(eq(mcpClients.clientId, clientId))
      .limit(1),
  );
  if (!row) return null;
  return {
    clientId: row.clientId,
    clientName: row.clientName,
    redirectUris: yield* decodeRedirectUris(row.redirectUrisJson).pipe(
      Effect.mapError(
        (cause) =>
          new McpFailure({
            operation: "decode registered redirect URIs",
            cause,
          }),
      ),
    ),
    authMethod: row.tokenEndpointAuthMethod,
    clientSecretHash: row.clientSecretHash,
    scopes: McpScope.parse(row.scope).scopes,
  };
});

export const authenticateClientEffect = Effect.fn(
  "McpOAuth.authenticateClient",
)(function* (
  db: Database,
  request: Request,
  form: ReadonlyMap<string, string>,
): Effect.fn.Return<Parsed<OAuthClient>, McpFailure> {
  const presented = presentedCredentials(request, form);
  if (!presented.ok) return presented;
  const credentials = presented.value;
  if (credentials === null)
    return {
      ok: false,
      error: invalidClient(
        "client_id is required (or client credentials in a Basic header).",
        false,
      ),
    };
  const basic = credentials.method === "client_secret_basic";
  const client = yield* findClientEffect(db, credentials.clientId);
  if (!client)
    return {
      ok: false,
      error: invalidClient("Unknown client. Register the client again.", basic),
    };
  if (client.authMethod !== credentials.method)
    return {
      ok: false,
      error: invalidClient(
        `This client is registered for token_endpoint_auth_method ${client.authMethod}.`,
        basic,
      ),
    };
  if (
    credentials.method !== "none" &&
    (client.clientSecretHash === null ||
      !constantTimeEqual(
        hashSecret(credentials.secret),
        client.clientSecretHash,
      ))
  )
    return {
      ok: false,
      error: invalidClient("Client authentication failed.", basic),
    };
  return { ok: true, value: client };
});
