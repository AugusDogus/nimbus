import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { check, io } from "@nimbus/api/drive-runtime";
import type { SpentCodes } from "../guess-budgets";
import { AuthRefusal, SessionUser, TotpCode } from "../contracts/auth-hooks";

const codeBody = Schema.decodeUnknownOption(TotpCode);
const sessionUser = Schema.decodeUnknownOption(SessionUser);
const validForMs = 90 * 1000;

type Source = {
  session: () => Promise<unknown>;
  challenge: () => Promise<string | false | null | undefined>;
  verification: (challenge: string) => Promise<{ value: string } | null>;
};

const accountOf = Effect.fn("Totp.accountOf")(function* (source: Source) {
  const session = sessionUser(
    yield* io("read authenticator session", source.session),
  );
  if (Option.isSome(session)) return session.value.user.id;
  const challenge = yield* io("read two-factor challenge", source.challenge);
  if (!challenge) return null;
  const verification = yield* io("load two-factor challenge", () =>
    source.verification(challenge),
  );
  return verification?.value ?? null;
});

export function makeReplayGuard(
  spent: SpentCodes,
  hash: (value: string) => string,
) {
  const reserved = new WeakMap<Request, string>();
  const reserve = Effect.fn("Totp.reserve")(function* (
    request: Request | undefined,
    body: unknown,
    source: Source,
  ) {
    const parsed = codeBody(body);
    if (!request || Option.isNone(parsed)) return;
    const account = yield* accountOf(source);
    if (account === null) return;
    const key = hash(`${account}:${parsed.value.code.replace(/\s/g, "")}`);
    const now = yield* Clock.currentTimeMillis;
    const accepted = yield* check("reserve authenticator code", () => {
      if (!spent.spend(key, now + validForMs, now)) return false;
      reserved.set(request, key);
      return true;
    });
    if (!accepted)
      return yield* new AuthRefusal({
        status: "UNAUTHORIZED",
        code: "TOTP_ALREADY_USED",
        message:
          "That code was already used. Wait for your authenticator app to show a new code, then enter it.",
      });
  });
  const failed = (request: Request | undefined) =>
    check("release refused authenticator code", () => {
      const key = request && reserved.get(request);
      if (request && key) {
        spent.unspend(key);
        reserved.delete(request);
      }
    });
  return { reserve, failed };
}
