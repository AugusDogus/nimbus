import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import { PairingDenied } from "../contracts/library";
import type { BrowserSession } from "../libraries/library-context";
import type {
  PairingReview,
  PairingDecision,
} from "../libraries/device-pairing";
import type { LibraryThrottleRule } from "../libraries/library-throttle";
import { PairingCode } from "../libraries/pairing-code";
import type { RateLimitDecision } from "../rate-limit";

type Decision = {
  pairingId: string;
  ticket: string;
  decision: PairingDecision;
};
type Pair<A> = Effect.Effect<A, DriveFailure>;

export class Pairings extends Context.Service<
  Pairings,
  {
    readonly now: () => number;
    readonly hit: (
      rules: readonly { key: string; rule: LibraryThrottleRule }[],
      now: number,
    ) => Pair<RateLimitDecision>;
    readonly pending: (
      session: BrowserSession,
      code: string,
      now: number,
    ) => Pair<PairingReview | null>;
    readonly verify: (
      session: BrowserSession,
      input: Decision,
    ) => Pair<boolean>;
    readonly available: (ownerId: string, id: string) => Pair<boolean>;
    readonly decide: (
      ownerId: string,
      input: Decision,
      now: number,
    ) => Pair<{ deviceName: string } | undefined>;
    readonly audit: (
      ownerId: string,
      input: Decision,
      deviceName: string,
    ) => Pair<void>;
  }
>()("@nimbus/web/server/implementation/library-pairing/Pairings") {}

const authorize = Effect.fn("DevicePairing.authorize")(function* (
  session: BrowserSession,
  address: string,
  action: "review" | "decide",
) {
  if (session.impersonatedBy !== null)
    return yield* new PairingDenied({
      error: {
        kind: "forbidden",
        message:
          "You are signed in as this person by an administrator, so you cannot pair a device to their account. Stop impersonating, then sign in as yourself. No device was paired.",
      },
    });
  const store = yield* Pairings;
  const now = store.now();
  const limit = yield* store.hit(
    [
      { key: session.userId, rule: `${action}PerAccount` },
      { key: address, rule: `${action}PerAddress` },
      { key: "all", rule: `${action}Global` },
    ],
    now,
  );
  if (!limit.allowed)
    return yield* new PairingDenied({
      error: {
        kind: "rate_limited",
        message: `Too many attempts. Wait ${Math.ceil(limit.retryAfterSeconds / 60)} minutes and try again. No device was paired.`,
        retryAfterSeconds: limit.retryAfterSeconds,
      },
    });
  return { store, now };
});

export const review = Effect.fn("DevicePairing.review")(function* (
  session: BrowserSession,
  input: string,
  address: string,
) {
  const { store, now } = yield* authorize(session, address, "review");
  const code = PairingCode.parse(input);
  if (code === null)
    return yield* new PairingDenied({
      error: {
        kind: "invalid",
        message:
          "Enter the 8-character code shown on the device, such as B7KD-M4Q9. No device was paired.",
      },
    });
  const pairing = yield* store.pending(session, code, now);
  if (!pairing)
    return yield* new PairingDenied({
      error: {
        kind: "not_found",
        message:
          "No device is waiting for this code. Check the code on the device, or start pairing again on the device to get a new one. No device was paired.",
      },
    });
  return pairing;
});

export const decide = Effect.fn("DevicePairing.decide")(function* (
  session: BrowserSession,
  input: Decision,
  address: string,
) {
  const { store, now } = yield* authorize(session, address, "decide");
  if (!(yield* store.verify(session, input)))
    return yield* new PairingDenied({
      error: {
        kind: "forbidden",
        message:
          "This page expired or was opened in another sign-in. Enter the code from the device again. No device was paired.",
      },
    });
  const { decision } = input;
  if (
    decision.kind === "approve" &&
    !(yield* store.available(session.userId, decision.libraryId))
  )
    return yield* new PairingDenied({
      error: {
        kind: "not_found",
        message:
          "That library was deleted or has no folders. Choose another library or create one in Settings. No device was paired.",
      },
    });
  const decided = yield* store.decide(session.userId, input, now);
  if (!decided)
    return yield* new PairingDenied({
      error: {
        kind: "not_found",
        message:
          "This code was already approved or denied, or it expired. Nothing more was changed. To pair the device, start pairing again on it.",
      },
    });
  yield* store.audit(session.userId, input, decided.deviceName);
  return decided;
}, Effect.uninterruptible);
