import * as Schema from "effect/Schema";

export class ThumbnailRenderFailure extends Schema.TaggedError<ThumbnailRenderFailure>()(
  "ThumbnailRenderFailure",
  {
    kind: Schema.Literals(["missing", "timeout", "failed"]),
    cause: Schema.Defect(),
  },
) {}

export type ThumbnailResult =
  | { type: "ready"; body: Uint8Array }
  | { type: "unavailable" };
