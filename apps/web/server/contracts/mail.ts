import * as Schema from "effect/Schema";

export const MailMessage = Schema.Struct({
  to: Schema.String,
  subject: Schema.String,
  text: Schema.String,
  html: Schema.String,
});
export type MailMessage = typeof MailMessage.Type;

export class MailDisabled extends Schema.TaggedError<MailDisabled>()(
  "MailDisabled",
  {
    message: Schema.String,
  },
) {}

export class MailFailure extends Schema.TaggedError<MailFailure>()(
  "MailFailure",
  {
    operation: Schema.Literals(["load SMTP transport", "send email"]),
    cause: Schema.Defect(),
  },
) {}

export class InvalidMailConfig extends Schema.TaggedError<InvalidMailConfig>()(
  "InvalidMailConfig",
  {
    message: Schema.String,
  },
) {}
