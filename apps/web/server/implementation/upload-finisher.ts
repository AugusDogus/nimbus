import * as Effect from "effect/Effect";
import {
  type Drive,
  type DriveFailure,
  type DriveRefusal,
  type PathError,
  io,
} from "@nimbus/api/drive-runtime";
import type { UploadRefusal } from "../contracts/uploads";
import { UploadLocks } from "../upload-locks";
import type { UploadStore } from "../upload-store";

export type Hook<A> = Effect.Effect<
  A,
  DriveFailure | DriveRefusal | PathError | UploadRefusal,
  Drive
>;
export type Metadata = Record<string, string | null> | undefined;
type Publish = (metadata: Metadata) => Hook<void>;

export function make(store: Pick<UploadStore, "isFinished" | "getUpload">) {
  const publishIfComplete = Effect.fn("UploadFinisher.publishIfComplete")(
    function* (id: string, publish: Publish) {
      if (yield* io("check upload completion", () => store.isFinished(id)))
        return;
      const staged = yield* io("read staged upload", () => store.getUpload(id));
      if (staged.size === undefined || staged.offset !== staged.size) return;
      yield* publish(staged.metadata);
    },
  );
  const pending = new Map<string, Hook<void>>();
  const finish = Effect.fn("UploadFinisher.finish")(function* (
    id: string,
    publish: Publish,
  ) {
    const task = yield* Effect.cached(
      UploadLocks.holdEffect(id, publishIfComplete(id, publish)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id);
          }),
        ),
      ),
    );
    const existing = pending.get(id);
    if (existing) return yield* existing;
    pending.set(id, task);
    yield* task;
  }, Effect.uninterruptible);
  const recover = (request: Request, id: string, publish: Publish) =>
    request.method === "HEAD"
      ? UploadLocks.holdThroughHandlerEffect(
          request,
          id,
          publishIfComplete(id, publish),
        )
      : Effect.void;
  return { finish, recover };
}
