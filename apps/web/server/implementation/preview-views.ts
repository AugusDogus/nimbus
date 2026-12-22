import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type { Access } from "@nimbus/api/access";
import { DriveFile, type OpenedDriveFile } from "@nimbus/api/drive-file";
import type { DriveStore, Share } from "@nimbus/api/drive-store";
import {
  Drive,
  type DriveFailure,
  type DriveRefusal,
  type PathError,
  check,
  io,
  resolve,
} from "@nimbus/api/drive-runtime";
import { WithheldResponse } from "./withheld-response";
import { FileVersion } from "../file-version";
import { SharePolicy } from "../share-policy";
import { DeadShareMessage } from "../dead-share-message";

export type Authorized = {
  access: Pick<Access, "require">;
  relative: string;
} & (
  | { share: null }
  | {
      share: Share;
      held: Effect.Effect<boolean, DriveFailure | DriveRefusal>;
    }
);
export type Authorization = (
  url: URL,
) => Effect.Effect<
  Authorized | Response,
  DriveFailure | DriveRefusal | PathError,
  Drive
>;
export type Store = Pick<DriveStore, "claimDownload" | "refundDownload">;

export class PreviewViews extends Context.Service<
  PreviewViews,
  {
    readonly claim: (id: string) => Effect.Effect<boolean, DriveFailure>;
    readonly refund: (id: string) => Effect.Effect<void, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/preview-views/PreviewViews") {}

export const layer = (store: Store) =>
  Layer.succeed(PreviewViews, {
    claim: (id) => io("claim preview download", () => store.claimDownload(id)),
    refund: (id) =>
      io("refund preview download", () => store.refundDownload(id)),
  });

type Preview = {
  readonly file: OpenedDriveFile;
  readonly version: FileVersion;
  readonly charge: "none" | "claim" | "exhausted";
};

type Plan = Response | Effect.Effect<Response, DriveFailure>;

export const view = Effect.fn("PreviewViews.view")(function* (
  request: Request,
  authorized: Authorized,
  validate: () => Response | null,
  prepare: (preview: Preview) => Plan,
  json: (status: number, message: string) => Response,
) {
  const { access, relative, share } = authorized;
  const held = authorized.share === null ? null : authorized.held;
  yield* check("authorize preview", () => access.require(relative, "read"));
  const denied = yield* check("validate preview", validate);
  if (denied) return denied;
  const { absolute } = yield* resolve(relative);
  const drive = yield* Drive;
  const views = yield* PreviewViews;
  const gone = () => json(404, DeadShareMessage.unknown);
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.acquireUseRelease(
        io("open preview file", () =>
          DriveFile.openFile(absolute, drive.root()),
        ),
        (file) =>
          Effect.gen(function* () {
            const version = FileVersion.of(file.stats);
            const uncounted =
              share !== null &&
              !(yield* check("verify preview cookie", () =>
                SharePolicy.continuesTransfer(
                  request,
                  share,
                  relative,
                  version,
                ),
              ));
            const exhausted =
              uncounted &&
              SharePolicy.availability(share, yield* Clock.currentTimeMillis)
                .kind === "exhausted";
            const plan = yield* check("prepare preview", () =>
              prepare({
                file,
                version,
                charge: exhausted ? "exhausted" : uncounted ? "claim" : "none",
              }),
            );
            if (plan instanceof Response)
              return held && !(yield* held)
                ? yield* WithheldResponse.instead(plan, gone)
                : plan;
            if (uncounted && (exhausted || !(yield* views.claim(share.id))))
              return json(404, DeadShareMessage.exhausted);
            const claimed = uncounted ? share : null;
            const answer = yield* Effect.exit(restore(plan));
            if (held && Exit.isSuccess(answer) && !(yield* held)) {
              const refused = yield* WithheldResponse.instead(
                answer.value,
                gone,
              );
              if (claimed) yield* views.refund(claimed.id);
              return refused;
            }
            return { answer, version, claimed };
          }),
        (file) =>
          io("close preview file", () => file.handle.close()).pipe(
            Effect.catch(({ cause }) =>
              Effect.logWarning(
                "Nimbus could not close a preview file. Its contents are unchanged. The descriptor is released when the process ends.",
                cause,
              ),
            ),
          ),
      );
      if (result instanceof Response) return result;
      const { claimed, answer, version } = result;
      if (claimed) {
        if (
          Exit.isSuccess(answer) &&
          answer.value.ok &&
          !request.signal.aborted
        ) {
          yield* check("issue preview cookie", () =>
            SharePolicy.allowPagesView(
              request,
              answer.value,
              claimed,
              relative,
              version,
            ),
          ).pipe(Effect.tapError(() => views.refund(claimed.id)));
          return answer.value;
        }
        yield* views.refund(claimed.id);
      }
      if (request.signal.aborted) return new Response(null, { status: 499 });
      return yield* answer;
    }),
  );
});
