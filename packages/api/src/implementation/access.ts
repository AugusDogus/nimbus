import * as Effect from "effect/Effect";
import { DriveRefusal } from "../contracts/drive";
import type { DriveStore } from "../drive-store";
import { io } from "./drive";
import type { accessFor, Access } from "../access";

const maxCachedUsers = 10_000;

export function make(
  store: Pick<DriveStore, "getUser" | "grantsForUser" | "accessEpoch">,
  build: typeof accessFor,
) {
  const users = new Map<string, { epoch: number; access: Access }>();
  const lookup = Effect.fn("Access.lookup")(function* (
    userId: string,
    epochRead?: Promise<number>,
  ) {
    const epoch = yield* io(
      "read access epoch",
      () => epochRead ?? store.accessEpoch(),
    );
    const cached = users.get(userId);
    if (cached?.epoch === epoch) return cached.access;
    const user = yield* io("load drive account", () => store.getUser(userId));
    if (!user || user.banned)
      return yield* new DriveRefusal({
        code: "UNAUTHORIZED",
        message: "Sign in to access your drive.",
      });
    const grants = yield* io("load drive grants", () =>
      store.grantsForUser(userId),
    );
    const access = build(user, grants);
    if (users.size >= maxCachedUsers) users.clear();
    users.set(userId, { epoch, access });
    return access;
  });
  return { lookup };
}
