import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { protectedProcedure, router } from "./index";
import { auditUser, recordAudit } from "./audit";
import { check, driveError } from "./drive-runtime";
import * as Passwords from "./implementation/app-passwords";
import * as Contract from "./contracts/app-passwords";

const live = Layer.succeed(Passwords.AppPasswords, {
  generate: check("generate app password", () => {
    const token = randomBytes(32).toString("base64url");
    return {
      id: randomUUID(),
      token: Redacted.make(token),
      tokenHash: createHash("sha256").update(token).digest("hex"),
    };
  }),
  audit: (user, action, id, name) =>
    check("audit app password change", () =>
      recordAudit({
        action,
        actor: auditUser(user),
        target: { type: "app_password", id, label: name },
      }),
    ),
});

export const appPasswordsRouter = router({
  list: protectedProcedure
    .output(Contract.listing)
    .query(({ ctx }) =>
      Passwords.list(ctx.drive, ctx.access.user).pipe(
        Effect.mapError(driveError),
        Effect.runPromise,
      ),
    ),
  create: protectedProcedure
    .input(Contract.createInput)
    .output(Contract.created)
    .mutation(({ ctx, input }) =>
      Passwords.create(
        ctx.drive,
        ctx.access.user,
        ctx.impersonatedBy,
        input.name,
      ).pipe(
        Effect.provide(live),
        Effect.map((token) => ({ token: Redacted.value(token) })),
        Effect.mapError(driveError),
        Effect.runPromise,
      ),
    ),
  revoke: protectedProcedure
    .input(Contract.revokeInput)
    .mutation(({ ctx, input }) =>
      Passwords.revoke(ctx.drive, ctx.access.user, input.id).pipe(
        Effect.provide(live),
        Effect.mapError(driveError),
        Effect.runPromise,
      ),
    ),
});
