import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { McpFailure } from "../contracts/mcp";
import type { OAuthContext } from "../mcp/oauth/context";

export class McpOAuth extends Context.Service<McpOAuth, OAuthContext>()(
  "@nimbus/web/server/implementation/mcp/McpOAuth",
) {}

export const mcpCall = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpFailure({ operation, cause }),
  });

export const mcpCheck = <A>(operation: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new McpFailure({ operation, cause }),
  });

export const session = Effect.fn("McpOAuth.session")(function* (
  headers: Headers,
) {
  const ctx = yield* McpOAuth;
  return yield* mcpCall("read MCP browser session", () =>
    ctx.getSession(headers),
  );
});
