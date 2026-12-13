import * as Schema from "effect/Schema";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  MailFailure,
  InvalidMailConfig,
  type MailMessage,
} from "./contracts/mail";
import { Mail, send } from "./implementation/mail";
export type { MailMessage } from "./contracts/mail";
/**
 * Outgoing email for password recovery. Disabled unless NIMBUS_SMTP_HOST and NIMBUS_SMTP_FROM are set.
 * Every setting is validated at startup so a half-configured server fails loudly
 * instead of silently dropping recovery messages.
 */
export type MailConfig =
  | { kind: "disabled" }
  | {
      kind: "smtp";
      host: string;
      port: number;
      security: "starttls" | "tls" | "plain";
      auth: { user: string; pass: string } | null;
      from: string;
    };

const variables = [
  "NIMBUS_SMTP_HOST",
  "NIMBUS_SMTP_PORT",
  "NIMBUS_SMTP_SECURITY",
  "NIMBUS_SMTP_USER",
  "NIMBUS_SMTP_PASSWORD",
  "NIMBUS_SMTP_FROM",
] as const;
type MailEnvironment = Readonly<Record<string, string | undefined>>;

const invalid = (problem: string) =>
  new InvalidMailConfig({
    message: `SMTP email is partly configured: ${problem} Password recovery email stays off until this is fixed. Set the NIMBUS_SMTP_* variables described in the README, or remove all of them to disable email.`,
  });

const parse = Effect.fn("Mail.parse")(function* (
  env: MailEnvironment,
): Effect.fn.Return<MailConfig, InvalidMailConfig> {
  const present = variables.filter(
    (name) => env[name] !== undefined && env[name] !== "",
  );
  if (present.length === 0) return { kind: "disabled" };
  const missing = (["NIMBUS_SMTP_HOST", "NIMBUS_SMTP_FROM"] as const).filter(
    (name) => !env[name],
  );
  if (missing.length > 0)
    return yield* invalid(
      `${missing.join(" and ")} must be set when ${present.join(", ")} is set.`,
    );
  for (const name of present)
    if (/[\r\n]/.test(env[name] ?? ""))
      return yield* invalid(`${name} must not contain line breaks.`);
  const host = (env.NIMBUS_SMTP_HOST ?? "").trim();
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host))
    return yield* invalid(
      `NIMBUS_SMTP_HOST "${host}" is not a host name or IP address.`,
    );
  const security = env.NIMBUS_SMTP_SECURITY ?? "starttls";
  if (security !== "starttls" && security !== "tls" && security !== "plain")
    return yield* invalid(
      `NIMBUS_SMTP_SECURITY is "${security}". Use starttls, tls, or plain.`,
    );
  const portText = env.NIMBUS_SMTP_PORT ?? (security === "tls" ? "465" : "587");
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535)
    return yield* invalid(
      `NIMBUS_SMTP_PORT is "${portText}". Use a number from 1 to 65535.`,
    );
  const user = env.NIMBUS_SMTP_USER ?? "";
  const pass = env.NIMBUS_SMTP_PASSWORD ?? "";
  if ((user === "") !== (pass === ""))
    return yield* invalid(
      "set both NIMBUS_SMTP_USER and NIMBUS_SMTP_PASSWORD, or neither for an unauthenticated relay.",
    );
  const from = (env.NIMBUS_SMTP_FROM ?? "").trim();
  if (!/^(?:[^<>@]*<[^<>\s@]+@[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+)$/.test(from))
    return yield* invalid(
      `NIMBUS_SMTP_FROM "${from}" is not a single address such as "Nimbus <nimbus@example.com>".`,
    );
  return {
    kind: "smtp",
    host,
    port,
    security:
      security === "tls" || security === "plain" ? security : "starttls",
    auth: user ? { user, pass } : null,
    from,
  };
});

export const MailConfig = {
  parse: (env: MailEnvironment) => Effect.runSync(parse(env)),
} as const;

export const mailConfig = Effect.runSync(
  Effect.gen(function* () {
    const env = yield* Effect.forEach(variables, (name) =>
      Effect.gen(function* () {
        const value = yield* Config.option(Config.Redacted(name));
        return [
          name,
          Option.isSome(value) ? Redacted.value(value.value) : undefined,
        ] as const;
      }),
    );
    return yield* parse(Object.fromEntries(env));
  }),
);

const smtp = (config: MailConfig) => {
  if (config.kind === "disabled")
    return Layer.succeed(Mail, { kind: "disabled" });
  const transport = Effect.tryPromise({
    try: async () => {
      const { default: nodemailer } = await import("nodemailer");
      return nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.security === "tls",
        requireTLS: config.security === "starttls",
        ignoreTLS: config.security === "plain",
        ...(config.auth && { auth: config.auth }),
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
    },
    catch: (cause) =>
      new MailFailure({ operation: "load SMTP transport", cause }),
  }).pipe(Effect.cached, Effect.runSync);
  return Layer.succeed(Mail, {
    kind: "smtp",
    from: config.from,
    deliver: Effect.fn("Mail.deliver")(function* (
      message: MailMessage & { from: string },
    ) {
      const sender = yield* transport;
      yield* Effect.tryPromise({
        try: () => sender.sendMail(message),
        catch: (cause) => new MailFailure({ operation: "send email", cause }),
      });
    }),
  });
};
const isMailFailure = Schema.is(MailFailure);
const mailLayer = smtp(mailConfig);
export const sendMailEffect = (message: MailMessage) =>
  send(message).pipe(Effect.provide(mailLayer));
export const sendMail = (message: MailMessage) =>
  sendMailEffect(message).pipe(
    Effect.mapError((error) => (isMailFailure(error) ? error.cause : error)),
    Effect.runPromise,
  );
