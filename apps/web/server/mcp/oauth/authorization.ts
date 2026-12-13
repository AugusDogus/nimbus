import * as Authorization from "../../implementation/mcp-authorization";
import type { OAuthContext } from "./context";
import { runOAuth } from "./run";
import { htmlError } from "./http";

export {
  issueConsentTicket,
  verifyConsentTicket,
  CONSENT_TICKET_TTL_MS,
  type AuthorizationRequest,
} from "./consent";
export {
  authorizationParams,
  clientRedirect,
  redirectTarget,
  signInUrl,
  validationMessage,
  optionalScopeFields,
  type ConsentView,
  type Validation,
} from "../../implementation/mcp-authorization";
export const validateAuthorization = (
  ctx: OAuthContext,
  params: URLSearchParams,
) => runOAuth(ctx, Authorization.validateAuthorization(params));
export const loadConsent = (
  ctx: OAuthContext,
  params: URLSearchParams,
  headers: Headers,
) => runOAuth(ctx, Authorization.loadConsent(params, headers));
const unavailable = (operation: string, error: unknown) => {
  console.error(
    `[mcp-oauth] ${operation} failed: ${error instanceof Error ? error.name : typeof error}`,
  );
  return htmlError(
    503,
    "Authorization unavailable",
    "Nimbus could not check this request right now. Nothing was shared. Try again in a moment.",
  );
};
export const handleAuthorize = (ctx: OAuthContext, request: Request) =>
  runOAuth(ctx, Authorization.handleAuthorize(request)).catch(
    (error: unknown) => unavailable("authorize", error),
  );
export const decideConsent = (ctx: OAuthContext, request: Request) =>
  runOAuth(ctx, Authorization.decideConsent(request)).catch((error: unknown) =>
    unavailable("consent", error),
  );
