import * as Tokens from "../../implementation/mcp-tokens";
import type { OAuthContext } from "./context";
import { runMcp, runOAuth } from "./run";

export { revokeGrant } from "./token-store";
export type { BearerAuth } from "../../implementation/mcp-tokens";
export const handleToken = (ctx: OAuthContext, request: Request) =>
  runOAuth(ctx, Tokens.handleToken(request));
export const handleRevoke = (ctx: OAuthContext, request: Request) =>
  runOAuth(ctx, Tokens.handleRevoke(request));
export const authenticateBearer = (
  ...args: Parameters<typeof Tokens.authenticateBearer>
) => runMcp(Tokens.authenticateBearer(...args));
