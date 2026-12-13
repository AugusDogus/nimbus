import * as Schema from "effect/Schema";

export class McpFailure extends Schema.TaggedError<McpFailure>()("McpFailure", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export const ConsentClaims = Schema.Struct({
  v: Schema.Literal(1),
  sid: Schema.NonEmptyString,
  uid: Schema.NonEmptyString,
  exp: Schema.Int,
  req: Schema.Struct({
    clientId: Schema.String,
    redirectUri: Schema.String,
    scope: Schema.String,
    state: Schema.NullOr(Schema.String),
    codeChallenge: Schema.String,
    resource: Schema.NullOr(Schema.String),
  }),
});
export type ConsentClaims = typeof ConsentClaims.Type;
