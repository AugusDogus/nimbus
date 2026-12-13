import * as Schema from "effect/Schema";

export const decodeJson = Schema.decodeOption(
  Schema.fromJsonString(Schema.Unknown),
);
export const decodePassword = Schema.decodeUnknownOption(
  Schema.Struct({
    password: Schema.RedactedFromValue(
      Schema.String.check(Schema.isMaxLength(128)),
    ),
  }),
);
