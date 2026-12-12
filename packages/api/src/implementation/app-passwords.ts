import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { DriveRefusal, type DriveFailure } from "../contracts/drive";
import type { DriveStore, DriveUser } from "../drive-store";
import { io } from "./drive";

export class AppPasswords extends Context.Service<
  AppPasswords,
  {
    readonly generate: Effect.Effect<
      { id: string; token: Redacted.Redacted<string>; tokenHash: string },
      DriveFailure
    >;
    readonly audit: (
      user: DriveUser,
      action: "app_password.created" | "app_password.revoked",
      id: string,
      name: string,
    ) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/api/implementation/app-passwords/AppPasswords") {}

export const list = Effect.fn("AppPasswords.list")(function* (
  drive: DriveStore,
  user: DriveUser,
) {
  const passwords = yield* io("list app passwords", () =>
    drive.listAppPasswords(user.id),
  );
  return passwords.map(({ id, name, createdAt }) => ({ id, name, createdAt }));
});

export const create = Effect.fn("AppPasswords.create")(function* (
  drive: DriveStore,
  user: DriveUser,
  impersonatedBy: string | null,
  name: string,
) {
  if (impersonatedBy !== null)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "An administrator signed in as this person cannot create app passwords for them. Stop impersonating, or ask them to create it. No password was created.",
    });
  const host = yield* AppPasswords;
  const { id, token, tokenHash } = yield* host.generate;
  const createdAt = yield* Clock.currentTimeMillis;
  yield* io("create app password", () =>
    drive.addAppPassword({ id, userId: user.id, name, tokenHash, createdAt }),
  );
  yield* host.audit(user, "app_password.created", id, name);
  return token;
});

export const revoke = Effect.fn("AppPasswords.revoke")(function* (
  drive: DriveStore,
  user: DriveUser,
  id: string,
) {
  const password = (yield* list(drive, user)).find((entry) => entry.id === id);
  if (!password) return;
  const host = yield* AppPasswords;
  yield* io("revoke app password", () => drive.removeAppPassword(id, user.id));
  yield* host.audit(user, "app_password.revoked", id, password.name);
});
