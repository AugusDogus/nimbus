import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { protectedProcedure, router } from "./index";
import { auditUser, recordAudit } from "./audit";
import { check, driveError } from "./drive-runtime";
import * as Passwords from "./implementation/app-passwords";
import * as Contract from "./contracts/app-passwords";

const live = Layer.succeed(Passwords.AppPasswords, {
  generate: Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const token = Base64Url.encode(yield* random.randomBytes(32));
    return {
      id: yield* random.uuidV4(),
      token: Redacted.make(token),
      tokenHash: yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(token),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.merge(SecureRandom.layerWebCrypto, Digest.layerWebCrypto),
    ),
  ),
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
