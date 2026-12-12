import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { passwordList } from "../password-list";

type Key = typeof passwordList;
export type Command =
  | {
      readonly kind: "create";
      readonly name: string;
      readonly reveal: (token: string) => void;
    }
  | { readonly kind: "revoke"; readonly id: string };

export class PasswordFailure extends Schema.TaggedError<PasswordFailure>()(
  "PasswordFailure",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

type Step<A> = Effect.Effect<A, PasswordFailure>;
export function make(client: {
  readonly create: (name: string) => Step<{ token: string }>;
  readonly revoke: (id: string) => Step<void>;
  readonly refresh: (key: Key) => Step<void>;
}) {
  return Effect.fn("AppPasswords.change")(function* ({
    command,
    reactivityKeys,
  }: {
    command: Command;
    reactivityKeys: Key;
  }) {
    if (command.kind === "create") {
      const { token } = yield* client.create(command.name);
      command.reveal(token);
    } else yield* client.revoke(command.id);
    return yield* Effect.result(client.refresh(reactivityKeys));
  }, Effect.uninterruptible);
}
