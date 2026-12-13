import * as Schema from "effect/Schema";

export const FileEvent = Schema.Struct({
  path: Schema.String,
  event: Schema.Literals(["rename", "change", "delete", "unknown"]),
  ts: Schema.Finite,
});
export type FileEvent = typeof FileEvent.Type;
export const isFileEvent = Schema.is(FileEvent);

export const FileDelta = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  type: Schema.Literals(["dir", "file", "other"]),
  action: Schema.Literals(["added", "removed", "changed"]),
  ts: Schema.Finite,
});
export type FileDelta = typeof FileDelta.Type;

export const FileUpdate = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("delta"), ...FileDelta.fields }),
  Schema.Struct({ kind: Schema.Literal("resync"), ts: Schema.Finite }),
]);
export type FileUpdate = typeof FileUpdate.Type;

export type QueuedFileEvent =
  | { kind: "event"; event: FileEvent }
  | { kind: "overflow" };
