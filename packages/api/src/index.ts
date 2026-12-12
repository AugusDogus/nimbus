import { initTRPC } from "@trpc/server";

import * as Effect from "effect/Effect";
import { authorize } from "./implementation/session";
import { driveError } from "./drive-runtime";
import { FilesystemFailure } from "./filesystem-failure";

import type { Context } from "./context";

export const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    // Unexpected errors carry the thrown message, which can name host paths or SQL. The
    // server logs the original; the client gets a message it can act on.
    if (error.code !== "INTERNAL_SERVER_ERROR") return shape;
    return {
      ...shape,
      message:
        "Nimbus could not complete this request because of an unexpected server error. The item may or may not have changed; refresh to check it before trying again. If this continues, ask a server administrator to check the Nimbus server logs.",
      data: { ...shape.data, stack: undefined },
    };
  },
});

/** Expected filesystem failures become typed errors instead of internal ones; see FilesystemFailure. */
const filesystemFailures = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.code === "INTERNAL_SERVER_ERROR") {
    const mapped = FilesystemFailure.toApiError(result.error.cause);
    if (mapped) throw mapped;
  }
  return result;
});

export const createCallerFactory = t.createCallerFactory;
export const router = t.router;
export const publicProcedure = t.procedure.use(filesystemFailures);

export const protectedProcedure = publicProcedure.use(async ({ ctx, next }) => {
  const account = await authorize(ctx.drive, ctx.session).pipe(
    Effect.mapError(driveError),
    Effect.runPromise,
  );
  return next({ ctx: { ...ctx, ...account } });
});
