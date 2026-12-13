import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  check,
  driveError,
  DriveFailure,
  DriveRefusal,
  io,
} from "@nimbus/api/drive-runtime";
import { LibraryDenied, type PairingDenied } from "../contracts/library";
import { changeDevice } from "../implementation/library-settings";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "@nimbus/api";
import { allowedOrigins } from "@/lib/auth";
import { ClientIp } from "../client-ip";
import { RequestOrigin } from "../request-origin";
import { DevicePairing } from "./device-pairing";
import { Libraries } from "./libraries";
import { LibraryCatalog } from "./library-catalog";
import type { BrowserSession, LibraryContext } from "./library-context";
import { libraryRuntime } from "./library-runtime";
import { PairedDevices } from "./paired-devices";

const codes = {
  invalid: "BAD_REQUEST",
  forbidden: "FORBIDDEN",
  not_found: "NOT_FOUND",
  confirm_devices: "PRECONDITION_FAILED",
  rate_limited: "TOO_MANY_REQUESTS",
} as const;

const isDriveError = Schema.is(Schema.Union([DriveFailure, DriveRefusal]));
const runSettings = <A>(
  operation: Effect.Effect<
    A,
    DriveFailure | DriveRefusal | LibraryDenied | PairingDenied
  >,
) =>
  operation.pipe(
    Effect.mapError((failure) => {
      if (isDriveError(failure)) return driveError(failure);
      const { kind, message } = failure.error;
      return new TRPCError({ code: codes[kind], message });
    }),
    Effect.runPromise,
  );

const warmCatalog =
  (runtime: LibraryContext) =>
  ({ id }: { id: string }) =>
    LibraryCatalog.refresh(runtime, id).pipe(
      Effect.catchTags({
        DriveFailure: () =>
          Effect.logWarning(
            "Nimbus could not refresh a library catalog. The next library request will retry.",
          ),
      }),
      Effect.forkDetach,
    );

const requireOrigin = Effect.fn("Libraries.requireOrigin")(function* (
  ctx: Pick<Request, "headers">,
) {
  if (!RequestOrigin.fromNimbus(ctx, allowedOrigins))
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message:
        "This request did not come from a Nimbus page. Nothing was changed.",
    });
});

const fromNimbusPage = protectedProcedure.use(({ ctx, next }) =>
  runSettings(
    requireOrigin(ctx).pipe(
      Effect.andThen(io("continue library mutation", () => next())),
    ),
  ),
);

const browserSession = Effect.fn("Libraries.browserSession")(function* (ctx: {
  access: { user: { id: string } };
  session: { session?: { id?: string } };
  impersonatedBy: string | null;
}): Effect.fn.Return<BrowserSession, DriveRefusal> {
  const sessionId = ctx.session.session?.id;
  if (!sessionId)
    return yield* new DriveRefusal({
      code: "UNAUTHORIZED",
      message: "Sign in to Nimbus in this browser to pair a device.",
    });
  return {
    userId: ctx.access.user.id,
    sessionId,
    impersonatedBy: ctx.impersonatedBy,
  };
});

const address = (headers: Headers) =>
  ClientIp.bucket(ClientIp.fromHeaders(headers));

const libraryInput = z.object({
  title: z.string().max(400),
  folders: z.array(z.string().max(4096)).max(50),
});

export const librariesRouter = router({
  settings: protectedProcedure.query(({ ctx }) => {
    const runtime = libraryRuntime();
    return runSettings(
      check("read library settings", () => ({
        pairing:
          runtime.origin.kind === "configured"
            ? ({ kind: "available" } as const)
            : ({ kind: "unavailable", reason: runtime.origin.reason } as const),
        libraries: Libraries.list(runtime, ctx.access.user.id),
        devices: PairedDevices.list(runtime, ctx.access.user.id),
        waiting: DevicePairing.waiting(runtime, ctx.access.user.id),
      })),
    );
  }),
  createLibrary: fromNimbusPage
    .input(libraryInput)
    .mutation(({ ctx, input }) => {
      const runtime = libraryRuntime();
      return runSettings(
        Libraries.createEffect(
          runtime,
          ctx.access,
          ctx.impersonatedBy !== null,
          input,
        ).pipe(Effect.tap(warmCatalog(runtime))),
      );
    }),
  updateLibrary: fromNimbusPage
    .input(
      libraryInput.extend({
        id: z.string().max(200),
        acknowledgedDevices: z.array(z.string().max(200)).max(200),
      }),
    )
    .mutation(({ ctx, input }) => {
      const runtime = libraryRuntime();
      return runSettings(
        Libraries.updateEffect(
          runtime,
          ctx.access,
          ctx.impersonatedBy !== null,
          input,
        ).pipe(Effect.tap(warmCatalog(runtime))),
      );
    }),
  deleteLibrary: fromNimbusPage
    .input(z.object({ id: z.string().max(200) }))
    .mutation(({ ctx, input }) => {
      return runSettings(
        check("delete library", () =>
          Libraries.remove(
            libraryRuntime(),
            ctx.access,
            ctx.impersonatedBy !== null,
            input.id,
          ),
        ).pipe(
          Effect.flatMap((removed) =>
            removed.ok
              ? Effect.succeed(removed.value)
              : new LibraryDenied({ error: removed.error }),
          ),
          Effect.tap(() => Effect.sync(() => LibraryCatalog.forget(input.id))),
        ),
      );
    }),
  revokeDevice: fromNimbusPage
    .input(z.object({ id: z.string().max(200) }))
    .mutation(({ ctx, input }) =>
      runSettings(
        changeDevice(
          "revoke",
          ctx.impersonatedBy !== null,
          check("disconnect paired device", () =>
            PairedDevices.revoke(libraryRuntime(), ctx.access.user, input.id),
          ),
        ).pipe(Effect.as({ revoked: true })),
      ),
    ),
  cancelPairing: fromNimbusPage
    .input(z.object({ id: z.string().max(200) }))
    .mutation(({ ctx, input }) =>
      runSettings(
        changeDevice(
          "cancel",
          ctx.impersonatedBy !== null,
          check("withdraw pairing approval", () =>
            DevicePairing.cancel(libraryRuntime(), ctx.access.user, input.id),
          ),
        ).pipe(Effect.as({ cancelled: true })),
      ),
    ),
  review: fromNimbusPage
    .input(z.object({ pairingCode: z.string().max(40) }))
    .mutation(({ ctx, input }) => {
      return runSettings(
        browserSession(ctx).pipe(
          Effect.flatMap((session) =>
            DevicePairing.reviewEffect(
              libraryRuntime(),
              session,
              input.pairingCode,
              address(ctx.headers),
            ),
          ),
        ),
      );
    }),
  decide: fromNimbusPage
    .input(
      z.object({
        pairingId: z.string().max(200),
        ticket: z.string().max(2000),
        decision: z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("approve"),
            libraryId: z.string().max(200),
          }),
          z.object({ kind: z.literal("deny") }),
        ]),
      }),
    )
    .mutation(({ ctx, input }) => {
      return runSettings(
        browserSession(ctx).pipe(
          Effect.flatMap((session) =>
            DevicePairing.decideEffect(
              libraryRuntime(),
              session,
              input,
              address(ctx.headers),
            ),
          ),
        ),
      );
    }),
});
