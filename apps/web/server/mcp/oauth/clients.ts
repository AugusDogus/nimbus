import * as Clients from "../../implementation/mcp-clients";
import type { OAuthContext } from "./context";
import { runMcp, runOAuth } from "./run";

export {
  DEFAULT_CLIENT_NAME,
  UNUSED_CLIENT_TTL_MS,
  MAX_UNUSED_CLIENTS,
  hashSecret,
  constantTimeEqual,
  parseRegistration,
  throttled,
  presentsCredentials,
  type OAuthClient,
} from "./client-metadata";
export const registerClient = (ctx: OAuthContext, request: Request) =>
  runOAuth(ctx, Clients.registerClientEffect(request));
export const findClient = (
  ...args: Parameters<typeof Clients.findClientEffect>
) => runMcp(Clients.findClientEffect(...args));
export const authenticateClient = (
  ...args: Parameters<typeof Clients.authenticateClientEffect>
) => runMcp(Clients.authenticateClientEffect(...args));
