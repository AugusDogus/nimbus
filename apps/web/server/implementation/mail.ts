import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  MailDisabled,
  type MailFailure,
  type MailMessage,
} from "../contracts/mail";

export class Mail extends Context.Service<
  Mail,
  | { readonly kind: "disabled" }
  | {
      readonly kind: "smtp";
      readonly from: string;
      readonly deliver: (
        message: MailMessage & { from: string },
      ) => Effect.Effect<void, MailFailure>;
    }
>()("@nimbus/web/server/implementation/mail") {}

export const send = Effect.fn("Mail.send")(function* (message: MailMessage) {
  const mail = yield* Mail;
  if (mail.kind === "disabled")
    return yield* new MailDisabled({
      message:
        "sendMail was called while SMTP email is disabled. Check mailConfig.kind before sending.",
    });
  yield* mail.deliver({ ...message, from: mail.from });
});
