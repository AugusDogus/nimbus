import * as Schema from "effect/Schema";

export const FileVersion = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  name: Schema.String,
  size: Schema.Natural,
  modifiedAt: Schema.Finite,
  archivedAt: Schema.Finite,
  archivedBy: Schema.NullOr(Schema.String),
});
export type FileVersion = typeof FileVersion.Type;

export class VersionConflict extends Schema.TaggedError<VersionConflict>()(
  "VersionConflict",
  {
    message: Schema.String,
  },
) {}

const path = { path: Schema.String };
export const historyInput = Schema.toStandardSchemaV1(Schema.Struct(path));
export const restoreInput = Schema.toStandardSchemaV1(
  Schema.Struct({ ...path, id: Schema.String.check(Schema.isUUID()) }),
);
