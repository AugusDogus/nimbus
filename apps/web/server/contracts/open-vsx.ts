import * as Schema from "effect/Schema";

export const extensionPart = Schema.NonEmptyString.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[\w.-]+$/u),
);
const label = Schema.optional(Schema.String.check(Schema.isMaxLength(200)));
const extension = {
  namespace: extensionPart,
  name: extensionPart,
  version: Schema.NonEmptyString.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^[\w.+-]+$/u),
  ),
  displayName: label,
};

export const Search = Schema.Struct({
  extensions: Schema.Array(
    Schema.Struct({
      ...extension,
      description: Schema.optional(
        Schema.String.check(Schema.isMaxLength(2000)),
      ),
    }),
  ),
});
export const Manifest = Schema.Struct({
  contributes: Schema.optional(
    Schema.Struct({
      iconThemes: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
});
export const Detail = Schema.Struct({ ...extension, license: label });
