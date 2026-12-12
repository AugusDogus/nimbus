import * as Schema from "effect/Schema";

export const SignedInSession = Schema.Struct({
  user: Schema.Struct({ id: Schema.NonEmptyString }),
  session: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      impersonatedBy: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

export const decodeSession = Schema.decodeUnknownOption(SignedInSession);
export const decodeSessionId = Schema.decodeUnknownOption(
  Schema.Struct({
    session: Schema.Struct({ id: Schema.String }),
  }),
);
