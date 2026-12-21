import * as Schema from "effect/Schema";

export const Details = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown),
);

/** Links detached into trash; those detached before links had targets carry their path. */
export const Shares = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    path: Schema.optional(Schema.String),
    mode: Schema.String,
  }),
);
export const ShareTargets = Schema.Array(
  Schema.Struct({ shareId: Schema.String, path: Schema.String }),
);
export const Grants = Schema.Array(
  Schema.Struct({
    subjectType: Schema.String,
    subjectId: Schema.String,
    path: Schema.String,
  }),
);

export class MissingBackfillMarker extends Schema.TaggedError<MissingBackfillMarker>()(
  "MissingBackfillMarker",
  { message: Schema.String },
) {}
