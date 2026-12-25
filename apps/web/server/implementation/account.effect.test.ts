import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { AccountStore, audit, overview } from "./account";
import { makeAttempts } from "./credential-attempts";
import { Mail, send } from "./mail";
import { MailFailure } from "../contracts/mail";
import * as Preferences from "./preferences";
import { purgeBefore } from "./audit-retention";

const store: AccountStore["Service"] = {
  accounts: Effect.die("unexpected accounts read"),
  audit: () => Effect.die("unexpected audit read"),
  sessions: () => Effect.die("unexpected sessions read"),
  passkeys: () => Effect.die("unexpected passkeys read"),
  twoFactorEnabled: () => Effect.die("unexpected account read"),
  hasAccounts: Effect.die("unexpected setup check"),
  mcpUrl: Effect.die("unexpected MCP check"),
  connections: () => Effect.die("unexpected connections read"),
};

it.effect(
  "refuses incomplete sessions and non-admin audit reads before accessing storage",
  () =>
    Effect.gen(function* () {
      const denied = yield* Effect.flip(audit(false, {}));
      expect(denied).toMatchObject({ code: "FORBIDDEN" });
      const unauthorized = yield* Effect.flip(
        overview({
          session: { id: "" },
          user: { id: "id", name: "", email: "" },
        }),
      );
      expect(unauthorized).toMatchObject({ code: "UNAUTHORIZED" });
    }).pipe(Effect.provideService(AccountStore, store)),
);

it.effect(
  "yields between full retention batches and stops on a partial one",
  () =>
    Effect.gen(function* () {
      let pauses = 0;
      const removed = yield* purgeBefore(
        123,
        2000,
        (cutoff, limit) => {
          expect(cutoff).toBe(123);
          return Effect.succeed(pauses === 0 ? limit : 3);
        },
        Effect.sync(() => {
          pauses++;
        }),
      );
      expect(removed).toBe(203);
      expect(pauses).toBe(1);
    }),
);

it.effect(
  "charges rejected credentials but not failed or interrupted verifications",
  () =>
    Effect.gen(function* () {
      let used = 0;
      const attempts = makeAttempts({
        check: (_key, _now, count = 1) =>
          used + count > 1
            ? { allowed: false, retryAfterSeconds: 5 }
            : { allowed: true },
        consume: () => {
          used++;
          return { allowed: true };
        },
      });
      const started = yield* Deferred.make<void>();
      const fiber = yield* attempts
        .runEffect(
          "client",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      expect(
        yield* attempts.runEffect("client", Effect.die("must not verify")),
      ).toMatchObject({ kind: "throttled" });
      yield* Fiber.interrupt(fiber);
      const error = yield* Effect.flip(
        attempts.runEffect("client", Effect.fail("offline")),
      );
      expect(error).toBe("offline");
      expect(used).toBe(0);
      expect(yield* attempts.runEffect("client", Effect.succeed(null))).toEqual(
        { kind: "rejected" },
      );
      expect(
        yield* attempts.runEffect("client", Effect.die("must not verify")),
      ).toMatchObject({ kind: "throttled" });
    }),
);

it.effect("keeps disabled SMTP distinct from transport failure", () =>
  Effect.gen(function* () {
    const message = {
      to: "a@example.test",
      subject: "Test",
      text: "",
      html: "",
    };
    const failed = new MailFailure({
      operation: "send email",
      cause: "offline",
    });
    const attempt = send(message);
    expect(
      yield* attempt.pipe(
        Effect.provideService(Mail, { kind: "disabled" }),
        Effect.flip,
      ),
    ).toMatchObject({
      message:
        "sendMail was called while SMTP email is disabled. Check mailConfig.kind before sending.",
    });
    expect(
      yield* attempt.pipe(
        Effect.provideService(Mail, {
          kind: "smtp",
          from: "b@example.test",
          deliver: () => failed,
        }),
        Effect.flip,
      ),
    ).toBe(failed);
  }),
);

it.effect("does not replace corrupt saved preferences with defaults", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(Preferences.get("account"));
    expect(failure.operation).toBe("decode saved list grouping");
  }).pipe(
    Effect.provideService(Preferences.Preferences, {
      read: () =>
        Effect.succeed({
          view: "list",
          sortField: "name",
          sortDirection: "asc",
          groupLists: true,
          listGrouping: "{",
        }),
      write: () => Effect.die("unexpected preferences write"),
    }),
  ),
);
