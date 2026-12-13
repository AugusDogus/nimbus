import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { decodeJson, decodePassword } from "../contracts/link-password";
import type { LinkPasswordAttempts } from "../link-password-attempts";
import { RateLimiter } from "../rate-limit";
import { RequestBody } from "../request-body";

export class LinkPassword extends Context.Service<
  LinkPassword,
  {
    readonly verify: (
      password: Redacted.Redacted<string>,
      hash: string,
    ) => Effect.Effect<boolean, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/link-password/LinkPassword") {}

const errors = {
  share: {
    malformed: "Send the share password as JSON.",
    missing: "Enter the share password.",
    incorrect: "That password is incorrect. Try again or ask the owner.",
  },
  request: {
    malformed: "Send the password as JSON.",
    missing: "Enter the password.",
    incorrect:
      "That password is incorrect. Try again or ask the person who sent the link.",
  },
};

type ProtectedLink = { token: string; passwordHash: string | null };
type Attempts<A> = LinkPasswordAttempts & { failed: (link: A) => void };

export const unlock = Effect.fn("LinkPassword.unlock")(function* <
  A extends ProtectedLink,
>(
  kind: keyof typeof errors,
  request: Request,
  link: A,
  attempts: Attempts<A>,
  cookies: (link: A & { passwordHash: string }) => string[],
) {
  const read = yield* io("read link password", () =>
    RequestBody.read(request, RequestBody.smallJsonBytes),
  );
  if (read.kind === "too_large")
    return RequestBody.tooLargeResponse(read.maxBytes);
  const json = decodeJson(new TextDecoder().decode(read.bytes));
  if (Option.isNone(json))
    return Response.json({ error: errors[kind].malformed }, { status: 400 });
  const body = decodePassword(json.value);
  if (Option.isNone(body))
    return Response.json({ error: errors[kind].missing }, { status: 400 });

  const headers = new Headers({ "Cache-Control": "no-store" });
  const { passwordHash } = link;
  if (passwordHash === null)
    return Response.json({ unlocked: true }, { headers });
  const attempt = yield* io("admit link password attempt", () =>
    attempts.begin(link.token, request),
  );
  if (attempt.kind === "refused")
    return RateLimiter.response(
      attempt.decision,
      "wrong passwords for this link",
    );
  const verifier = yield* LinkPassword;
  if (!(yield* verifier.verify(body.value.password, passwordHash))) {
    yield* check("audit wrong link password", () => attempts.failed(link));
    return Response.json({ error: errors[kind].incorrect }, { status: 401 });
  }
  yield* check("refund successful password attempt", () => attempt.succeeded());
  const issued = yield* check("issue link cookies", () =>
    cookies({ ...link, passwordHash }),
  );
  for (const cookie of issued) headers.append("Set-Cookie", cookie);
  return Response.json({ unlocked: true }, { headers });
});
