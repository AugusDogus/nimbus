import { expect, it } from "@effect/vitest";
import { linkTargets } from "@nimbus/api/link-targets-testing";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { DriveFailure } from "@nimbus/api/drive-runtime";
import { LinkPassword, unlock } from "./link-password";
import { authorize } from "./public-transfer";

const share = {
  token: "link",
  id: "id",
  createdBy: "owner",
  targets: linkTargets("private"),
  createdAt: 0,
  expiresAt: null,
  passwordHash: "hash",
  mode: "download",
  maxDownloads: 1,
  downloadCount: 0,
} as const;

const post = (body: string) =>
  new Request("https://example.test/share", { method: "POST", body });

it.effect("rejects malformed passwords before spending any guesses", () =>
  Effect.gen(function* () {
    const send = (body: string) =>
      unlock(
        "share",
        post(body),
        share,
        {
          begin: () => expect.fail("invalid input must not use a guess"),
          failed: () => expect.fail("no attempt to audit"),
        },
        () => [],
      ).pipe(
        Effect.provideService(LinkPassword, {
          verify: () => expect.fail("invalid input must not be checked"),
        }),
      );
    expect((yield* send("{")).status).toBe(400);
    expect((yield* send('{"password": 42}')).status).toBe(400);
    expect((yield* send("x".repeat(4097))).status).toBe(413);
  }),
);

it.effect(
  "counts before verification and refunds only a correct password",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const send = (password: string) =>
        unlock(
          "request",
          post(`{"password":"${password}"}`),
          share,
          {
            begin: async () => {
              events.push("count");
              return {
                kind: "admitted",
                succeeded: () => events.push("refund"),
              };
            },
            failed: () => events.push("audit"),
          },
          () => ["unlock=yes"],
        ).pipe(
          Effect.provideService(LinkPassword, {
            verify: (value, hash) => {
              events.push("verify");
              return Effect.succeed(
                hash === share.passwordHash &&
                  Redacted.value(value) === "correct",
              );
            },
          }),
        );
      const wrong = yield* send("wrong");
      expect(wrong.status).toBe(401);
      expect(wrong.headers.has("set-cookie")).toBe(false);
      const ok = yield* send("correct");
      expect(ok.headers.get("set-cookie")).toBe("unlock=yes");
      expect(events).toEqual([
        "count",
        "verify",
        "audit",
        "count",
        "verify",
        "refund",
      ]);
    }),
);

const get = new Request("https://example.test/share");
it.effect("discards a prepared download after losing the last claim", () =>
  Effect.gen(function* () {
    const prepared = new Response("private bytes");
    const response = yield* authorize(
      get,
      prepared,
      share,
      "",
      null,
      Effect.succeed(false),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(prepared.bodyUsed).toBe(true);
  }),
);

it.effect("preserves a failed claim and closes the unsent body", () =>
  Effect.gen(function* () {
    const prepared = new Response("private bytes");
    const failure = new DriveFailure({
      operation: "claim",
      cause: "private database error",
    });
    const error = yield* Effect.flip(
      authorize(get, prepared, share, "", null, failure),
    );
    expect(error).toBe(failure);
    expect(prepared.bodyUsed).toBe(true);
  }),
);

it.effect(
  "a throttled password attempt never verifies or issues a cookie",
  () =>
    Effect.gen(function* () {
      const response = yield* unlock(
        "share",
        post('{"password":"guess"}'),
        share,
        {
          begin: async () => ({
            kind: "refused",
            decision: { allowed: false, retryAfterSeconds: 7 },
          }),
          failed: () =>
            expect.fail("A throttled attempt must not be audited as incorrect"),
        },
        () => expect.fail("No unlock cookies on refusal"),
      ).pipe(
        Effect.provideService(LinkPassword, {
          verify: () => expect.fail("Do not verify a throttled guess"),
        }),
      );
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("7");
    }),
);

it.effect(
  "a view-only transfer refuses an attachment before charging a download",
  () =>
    Effect.gen(function* () {
      const prepared = new Response("private bytes", {
        headers: { "content-disposition": "attachment" },
      });
      const response = yield* authorize(
        get,
        prepared,
        { ...share, mode: "view" },
        "",
        null,
        Effect.sync(() =>
          expect.fail("Refused previews must not spend a download"),
        ),
      );
      expect(response.status).toBe(403);
      expect(prepared.bodyUsed).toBe(true);
    }),
);

it.effect("a successful claim hands the live stream to the visitor", () =>
  Effect.gen(function* () {
    const prepared = new Response("public bytes");
    const response = yield* authorize(
      get,
      prepared,
      share,
      "",
      null,
      Effect.succeed(true),
    );
    expect(response).toBe(prepared);
    expect(yield* Effect.promise(() => response.text())).toBe("public bytes");
  }),
);
