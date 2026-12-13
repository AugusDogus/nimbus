import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import { DriveRefusal, type DriveFailure } from "@nimbus/api/drive-runtime";
import { ClientIp } from "../client-ip";
import type { CredentialAttempts } from "../credential-attempts";
import { WebDavThrottled } from "../contracts/webdav";

export class WebDavAuth extends Context.Service<
  WebDavAuth,
  {
    readonly attempts: Pick<CredentialAttempts, "runEffect" | "failEffect">;
    readonly passwordOwner: (
      token: string,
    ) => Effect.Effect<string | null, DriveFailure>;
    readonly access: (
      userId: string,
    ) => Effect.Effect<Access, DriveFailure | DriveRefusal>;
    readonly auditFailure: (email: string) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/webdav-auth/WebDavAuth") {}

const unauthorized = () =>
  new DriveRefusal({
    code: "UNAUTHORIZED",
    message: "Use your email and a Nimbus app password.",
  });

const verify = Effect.fn("WebDav.verify")(function* (
  auth: WebDavAuth["Service"],
  encoded: string,
) {
  const credentials = Buffer.from(encoded, "base64").toString("utf8");
  const colon = credentials.indexOf(":");
  const email = colon < 1 ? "" : credentials.slice(0, colon);
  if (colon >= 1) {
    const owner = yield* auth.passwordOwner(credentials.slice(colon + 1));
    if (owner !== null) {
      const access = yield* auth.access(owner);
      if (access.user.email.toLowerCase() === email.toLowerCase())
        return access;
    }
  }
  yield* auth.auditFailure(email);
  return null;
});

export const authenticate = Effect.fn("WebDav.authenticate")(function* (
  request: Request,
  phase: "sign-in" | "recheck",
) {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Basic ")) return yield* unauthorized();
  const auth = yield* WebDavAuth;
  const key = ClientIp.bucket(ClientIp.fromHeaders(request.headers));
  const check = verify(auth, header.slice(6));
  if (phase === "recheck") {
    const access = yield* check;
    if (access) return access;
    yield* auth.attempts.failEffect(key);
    return yield* unauthorized();
  }
  const attempt = yield* auth.attempts.runEffect(key, check);
  if (attempt.kind === "verified") return attempt.value;
  if (attempt.kind === "rejected") return yield* unauthorized();
  return yield* new WebDavThrottled({
    retryAfterSeconds: attempt.retryAfterSeconds,
  });
});
