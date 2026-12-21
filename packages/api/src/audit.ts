import { AsyncLocalStorage } from "node:async_hooks";
import { createEventQueue } from "./event-queue";
import { z } from "zod";

/**
 * Security audit trail. Call `recordAudit` after an action succeeds (or, for failures
 * such as rejected sign-ins, when it is refused). Recording never throws and never
 * waits for storage: events are queued and written in batches by the sink that the
 * server installs at startup, keeping writes off request hot paths.
 */
export const auditActions = [
  "auth.sign_in",
  "auth.sign_in_failed",
  "auth.rate_limited",
  "auth.password_changed",
  "auth.password_reset_requested",
  "auth.password_reset",
  "auth.two_factor_enabled",
  "auth.two_factor_disabled",
  "auth.recovery_codes_regenerated",
  "auth.passkey_added",
  "auth.passkey_removed",
  "auth.session_revoked",
  "auth.sessions_revoked",
  "account.created",
  "account.updated",
  "account.role_changed",
  "account.disabled",
  "account.enabled",
  "account.removed",
  "account.password_set",
  "account.second_factors_reset",
  "account.sessions_revoked",
  "account.impersonation_started",
  "account.impersonation_stopped",
  "group.saved",
  "group.removed",
  "grant.added",
  "grant.removed",
  "share.created",
  "share.updated",
  "share.revoked",
  "share.items_removed",
  "share.password_failed",
  "file_request.created",
  "file_request.updated",
  "file_request.revoked",
  "file_request.password_failed",
  "version.restored",
  "trash.moved",
  "trash.restored",
  "trash.purged",
  "trash.expired",
  "trash.emptied",
  "backup.created",
  "backup.downloaded",
  "mcp.client_approved",
  "mcp.client_disconnected",
  "mcp.token_failed",
  "library.created",
  "library.updated",
  "library.deleted",
  "device.pairing_approved",
  "device.pairing_denied",
  "device.revoked",
  "app_password.created",
  "app_password.revoked",
  "webdav.auth_failed",
  "setting.changed",
  "update.installed",
  "update.install_failed",
  "update.rolled_back",
  "update.rollback_failed",
] as const;
export type AuditAction = (typeof auditActions)[number];

export type AuditActor =
  | { type: "user"; id: string; label: string }
  | { type: "anonymous"; label?: string }
  | { type: "system" };

export type AuditTarget = {
  type:
    | "user"
    | "group"
    | "path"
    | "share"
    | "file_request"
    | "session"
    | "app_password"
    | "passkey"
    | "backup"
    | "mcp_client"
    | "library"
    | "device"
    | "setting"
    | "release";
  id: string;
  label?: string;
};

export type AuditDetails = Record<string, string | number | boolean | null>;

export type AuditEvent = {
  action: AuditAction;
  actor: AuditActor;
  target?: AuditTarget;
  details?: AuditDetails;
  ip?: string;
  userAgent?: string;
};

/** The administrator acting in someone else's session, recorded on every event it causes. */
export type AuditImpersonator = { id: string; label: string };

export type AuditRequest = {
  ip: string;
  userAgent?: string;
  /** Set once the request's session turns out to be an impersonation. */
  impersonator?: AuditImpersonator;
};

/**
 * Runs a request handler with its client metadata, so events recorded anywhere below it
 * carry the client address and user agent without threading them through every call.
 */
export const runWithAuditRequest = <T>(
  request: AuditRequest,
  handler: () => T,
) => requests.run(request, handler);

/**
 * Marks the rest of the current request as an administrator acting in someone else's
 * session, so every event it records names who really acted.
 */
export const markAuditImpersonator = (impersonator: AuditImpersonator) => {
  const request = requests.getStore();
  if (request) request.impersonator = impersonator;
};

export const auditUser = (user: { id: string; email: string }): AuditActor => ({
  type: "user",
  id: user.id,
  label: user.email,
});

const claimedEmail = z.email().max(320);

/**
 * An unauthenticated caller, labeled with the email address they claimed only when it is
 * one. Text typed into an email field can be a password, which must never be stored.
 */
export const anonymousActor = (claimed: string | undefined): AuditActor => {
  const email = claimedEmail.safeParse(claimed?.trim());
  return email.success
    ? { type: "anonymous", label: email.data.toLowerCase() }
    : { type: "anonymous" };
};

export type RecordedAuditEvent = AuditEvent & { at: number };
export type AuditSink = (events: RecordedAuditEvent[]) => Promise<void>;

const requests = new AsyncLocalStorage<AuditRequest>();
const maxQueued = 10_000;
const queue = createEventQueue<RecordedAuditEvent>("audit", maxQueued, 200);

/** Queues an audit event. Safe to call from any request path. */
export function recordAudit(event: AuditEvent) {
  const request = requests.getStore();
  const impersonator = request?.impersonator;
  const queued = queue.append({
    ...(request && { ip: request.ip, userAgent: request.userAgent }),
    ...event,
    ...(impersonator && {
      details: {
        ...event.details,
        impersonatedBy: impersonator.label,
        impersonatedById: impersonator.id,
      },
    }),
    at: Date.now(),
  });
  if (!queued)
    console.error(
      `Nimbus audit queue is full (${maxQueued} events). Dropping "${event.action}". Check that the database is writable; earlier events remain queued.`,
    );
}

export const flushAuditEffect = queue.flushEffect;
export const flushAudit = queue.flush;
export const setAuditSink = queue.install;
export const resetAuditForTest = queue.reset;
