import * as Exit from "effect/Exit";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Share } from "@nimbus/api/drive-store";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { DeadShareMessage } from "../dead-share-message";
import type { FileVersion } from "../file-version";
import { SharePolicy } from "../share-policy";

export const refuse = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  );

export const authorize = Effect.fn("PublicTransfer.authorize")(
  function* (
    request: Request,
    response: Response,
    share: Share,
    relative: string,
    version: FileVersion | null,
    claim: Effect.Effect<boolean, DriveFailure>,
  ) {
    if (!SharePolicy.permitsResponse(share.mode, response))
      return refuse(
        403,
        "This file cannot be previewed, and this link allows previews only. Ask the owner for a download link.",
      );
    const counted = yield* check("check transfer proof", () =>
      SharePolicy.countsAsTransfer(request, response, share, relative, version),
    );
    if (counted) {
      if (!(yield* claim)) return refuse(404, DeadShareMessage.exhausted);
      yield* check("issue transfer proof", () =>
        SharePolicy.allowContinuation(
          request,
          response,
          share,
          relative,
          version,
        ),
      );
    } else if (
      response.status !== 206 &&
      !(yield* check("verify continuing transfer", () =>
        SharePolicy.continuesView(request, response, share, relative, version),
      )) &&
      SharePolicy.availability(share, yield* Clock.currentTimeMillis).kind ===
        "exhausted"
    )
      return refuse(404, DeadShareMessage.exhausted);
    return response;
  },
  (decision, _request, response) =>
    decision.pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) && exit.value === response) return Effect.void;
        const body = response.body;
        if (!body) return Effect.void;
        return io("discard refused public transfer", () => body.cancel()).pipe(
          Effect.catch(({ cause }) =>
            Effect.logWarning(
              "Nimbus could not close a refused download stream. The visitor received no file.",
              cause,
            ),
          ),
        );
      }),
      Effect.uninterruptible,
    ),
);
