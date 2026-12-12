import * as Schema from "effect/Schema";

export const SafePath = Schema.Struct({
  absolute: Schema.String,
  relative: Schema.String,
});
export type SafePath = typeof SafePath.Type;

export const ListingInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.optional(Schema.String),
    includeStats: Schema.optional(Schema.Boolean),
  }),
);

export const FileEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.Literals(["dir", "file"]),
  mtime: Schema.Finite,
  size: Schema.Natural,
});
export type FileEntry = typeof FileEntry.Type;
export const StatedEntry = Schema.Struct({
  ...FileEntry.fields,
  createdMs: Schema.Finite,
});
export type StatedEntry = typeof StatedEntry.Type;

export class PathError extends Schema.TaggedError<PathError>()("PathError", {
  code: Schema.Literals(["BAD_REQUEST", "FORBIDDEN"]),
  message: Schema.String,
}) {}

export class DriveRefusal extends Schema.TaggedError<DriveRefusal>()(
  "DriveRefusal",
  {
    code: Schema.Literals([
      "BAD_REQUEST",
      "FORBIDDEN",
      "NOT_FOUND",
      "CONFLICT",
      "UNAUTHORIZED",
    ]),
    message: Schema.String,
  },
) {}

export class DriveFailure extends Schema.TaggedError<DriveFailure>()(
  "DriveFailure",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const file = { path: Schema.String, size: Schema.Natural, etag: Schema.String };
export const TextRead = Schema.Union([
  Schema.Struct({ ...file, kind: Schema.Literal("binary") }),
  Schema.Struct({
    ...file,
    kind: Schema.Literal("text"),
    offset: Schema.Natural,
    content: Schema.String,
    nextOffset: Schema.NullOr(Schema.Natural),
  }),
]);
export type TextRead = typeof TextRead.Type;
