import * as Schema from "effect/Schema";

export const SignedIn = Schema.Struct({
  session: Schema.Struct({ id: Schema.NonEmptyString }),
  user: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.String,
    email: Schema.String,
  }),
});
export type SignedIn = typeof SignedIn.Type;

const filter = Schema.optional(Schema.String.check(Schema.isMaxLength(200)));
export const AuditFilters = Schema.Struct({
  action: filter,
  actor: filter,
  from: filter,
  to: filter,
  before: filter,
});
export type AuditFilters = typeof AuditFilters.Type;
