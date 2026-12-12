import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DriveRefusal } from "../contracts/drive";
import {
  decodeSession,
  decodeSessionId,
  type SignedInSession,
} from "../contracts/session";
import { lookupAccess } from "../access";
import type { DriveStore } from "../drive-store";
import { io } from "./drive";

export const identify = Effect.fn("Session.identify")(function* (
  input: unknown,
  message: string,
) {
  const decoded = decodeSession(input);
  if (Option.isNone(decoded))
    return yield* new DriveRefusal({ code: "UNAUTHORIZED", message });
  const session: typeof SignedInSession.Type = decoded.value;
  const impersonatedBy = session.session?.impersonatedBy ?? null;
  return {
    session,
    impersonatedBy,
    ownSession: session.session?.id !== undefined && impersonatedBy === null,
  };
});

export const authorize = Effect.fn("Session.authorize")(function* (
  drive: DriveStore,
  input: unknown,
  message: string = "Authentication required",
) {
  const account = yield* identify(input, message);
  const access = yield* lookupAccess(drive, account.session.user.id);
  return { ...account, access };
});

export const read = Effect.fn("Session.read")(function* (
  lookup: () => Promise<unknown>,
) {
  const load = io("read account session", lookup);
  const session = yield* load;
  const signedIn = decodeSessionId(session);
  const valid = Effect.map(load, (value) => {
    const current = decodeSessionId(value);
    return (
      Option.isSome(signedIn) &&
      Option.isSome(current) &&
      signedIn.value.session.id === current.value.session.id
    );
  });
  return { session, valid };
});
