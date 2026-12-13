import * as Effect from "effect/Effect";
import {
  McpOAuth,
  mcpCall,
  session as getSession,
} from "@/server/implementation/mcp";
import { runOAuth } from "@/server/mcp/oauth/run";
import { revokeConnectionEffect } from "@/server/implementation/mcp-connections";
import { json } from "@/server/mcp/oauth/http";
import { withMcp } from "@/server/mcp/runtime";

const disconnect = Effect.fn("McpConnection.disconnect")(function* (
  request: Request,
  params: Promise<{ id: string }>,
) {
  const oauth = yield* McpOAuth;
  if (request.headers.get("origin") !== oauth.origin)
    return json(
      {
        error:
          "This request did not come from Nimbus Settings. Nothing was disconnected.",
      },
      { status: 403 },
    );
  const session = yield* getSession(request.headers);
  if (!session)
    return json(
      {
        error:
          "Your session ended. Sign in again, then retry. Nothing was disconnected.",
      },
      { status: 401 },
    );
  const revoked = yield* revokeConnectionEffect(
    oauth.db,
    session.userId,
    (yield* mcpCall("resolve MCP connection id", () => params)).id,
    oauth.now(),
  );
  return revoked
    ? new Response(null, { status: 204 })
    : json(
        {
          error:
            "This app is already disconnected. Reload the page to see current connections.",
        },
        { status: 404 },
      );
});
export const DELETE = (
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) =>
  withMcp("revoke connection", (oauth) =>
    runOAuth(oauth, disconnect(request, params)),
  );
