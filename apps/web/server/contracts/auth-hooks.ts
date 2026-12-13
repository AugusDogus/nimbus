import * as Schema from "effect/Schema";

export class AuthRefusal extends Schema.TaggedError<AuthRefusal>()(
  "AuthRefusal",
  {
    status: Schema.Literals([
      "FORBIDDEN",
      "UNAUTHORIZED",
      "CONFLICT",
      "BAD_REQUEST",
      "NOT_FOUND",
    ]),
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}

export class SignInLimited extends Schema.TaggedError<SignInLimited>()(
  "SignInLimited",
  { retryAfterSeconds: Schema.Number },
) {}

export class InvalidAuthOrigin extends Schema.TaggedError<InvalidAuthOrigin>()(
  "InvalidAuthOrigin",
  { message: Schema.String },
) {}

const role = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
export const AdminChange = Schema.Struct({
  userId: Schema.String,
  role: Schema.optional(role),
  data: Schema.optional(
    Schema.Struct({
      role: Schema.optional(role),
      banned: Schema.optional(Schema.Boolean),
    }),
  ),
});
export const SocialSignIn = Schema.Struct({
  idToken: Schema.Unknown.check(
    Schema.makeFilter((value) => value !== undefined),
  ),
});
export const SignIn = Schema.Struct({ email: Schema.String });
export const Account = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
});
export type Account = typeof Account.Type;
export const NewSession = Schema.Struct({ user: Account });
export const Impersonated = Schema.Struct({
  session: Schema.Struct({ impersonatedBy: Schema.NonEmptyString }),
});
export const Administrator = Schema.Struct({ role: Schema.String });
export const TargetAccount = Schema.Struct({ userId: Schema.String });
export const TotpCode = Schema.Struct({ code: Schema.String });
export const SessionUser = Schema.Struct({
  user: Schema.Struct({ id: Schema.String }),
});
