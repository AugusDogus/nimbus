import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { lookupAccess, type Access } from "@nimbus/api/access";
import {
  authorize,
  DriveFailure,
  DriveRefusal,
  io,
  resolve,
} from "@nimbus/api/drive-runtime";
import type { DriveStore } from "@nimbus/api/drive-store";
import {
  commitStagedFileEffect,
  fileTag,
  type StagedFile,
} from "@nimbus/api/file-content";
import { EditConflict, EditTooLarge } from "../contracts/editor-save";

type Write = Effect.Effect<void, DriveFailure>;
type EditorFile = {
  readonly staged: StagedFile;
  readonly write: (bytes: Uint8Array) => Write;
  readonly sync: Write;
  readonly close: Write;
};

export class EditorStaging extends Context.Service<
  EditorStaging,
  {
    readonly open: Effect.Effect<EditorFile, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/editor-save/EditorStaging") {}

const receive = Effect.fn("EditorSave.receive")(function* (
  file: EditorFile,
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
) {
  let written = 0;
  yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: (cause) =>
      new DriveFailure({ operation: "read edited file body", cause }),
  }).pipe(
    Stream.runForEach(
      (bytes): Effect.Effect<void, DriveFailure | EditTooLarge> => {
        written += bytes.byteLength;
        if (written > maxBytes) return new EditTooLarge({ maxBytes });
        return Effect.uninterruptible(file.write(bytes));
      },
    ),
  );
  yield* Effect.uninterruptible(file.sync);
});

export const withEdit = Effect.fn("EditorSave.withEdit")(function* <A, E, R>(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  publish: (staged: StagedFile) => Effect.Effect<A, E, R>,
) {
  const staging = yield* EditorStaging;
  // external: Register both finalizers before unmasking the stream. The descriptor must close before rename.
  return yield* Effect.uninterruptibleMask((restore) =>
    staging.open.pipe(
      Effect.flatMap((file) =>
        restore(receive(file, body, maxBytes)).pipe(
          Effect.onExit(() => file.close),
          Effect.andThen(() => restore(publish(file.staged))),
          Effect.onExit(() => io("discard staged edit", file.staged.discard)),
        ),
      ),
    ),
  );
});

type Edit = {
  store: DriveStore;
  access: Access;
  requested: string;
  ifMatch: string;
  body: ReadableStream<Uint8Array>;
  maxBytes: number;
};

const publish = Effect.fn("EditorSave.publish")(function* (
  { store, access, ifMatch }: Edit,
  relative: string,
  staged: StagedFile,
) {
  const outcome = yield* commitStagedFileEffect(
    {
      userId: access.user.id,
      authorize: () => lookupAccess(store, access.user.id),
      drive: store,
    },
    relative,
    staged,
    (current) =>
      current !== null && (ifMatch === "*" || ifMatch === fileTag(current)),
  );
  if (outcome.kind === "replaced")
    return {
      etag: fileTag(outcome.entry),
      size: outcome.entry.size,
      mtime: outcome.entry.mtime,
    };
  if (outcome.kind === "is_directory")
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Only files can be edited. Choose a file and try again.",
    });
  if (outcome.kind === "precondition_failed" && outcome.current !== null)
    return yield* new EditConflict();
  return yield* new DriveRefusal({
    code: "NOT_FOUND",
    message:
      "This file no longer exists, so your edits were not saved. Copy your changes, then reopen or recreate the file.",
  });
});

export const save = Effect.fn("EditorSave.save")(function* (edit: Edit) {
  const target = yield* resolve(edit.requested);
  yield* authorize(edit.access, target.relative, "write");
  return yield* withEdit(edit.body, edit.maxBytes, (staged) =>
    publish(edit, target.relative, staged),
  );
});
