import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { identify, read } from "./session";

it.effect("distinguishes browser, impersonated and token sessions", () =>
  Effect.gen(function* () {
    const user = { id: "member" };
    expect((yield* identify({ user }, "sign in")).ownSession).toBe(false);
    expect(
      (yield* identify({ user, session: { id: "one" } }, "sign in")).ownSession,
    ).toBe(true);
    expect(
      yield* identify(
        { user, session: { id: "one", impersonatedBy: "admin" } },
        "sign in",
      ),
    ).toMatchObject({ ownSession: false, impersonatedBy: "admin" });
    expect(
      (yield* Effect.flip(identify({ user: { id: "" } }, "sign in"))).code,
    ).toBe("UNAUTHORIZED");
  }),
);

it.effect("requires the original session on every stream recheck", () =>
  Effect.gen(function* () {
    let id = "first";
    const { valid } = yield* read(async () => ({ session: { id } }));
    expect(yield* valid).toBe(true);
    id = "other";
    expect(yield* valid).toBe(false);
  }),
);
