import { useState } from "react";
import { useAtomSet } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import { queryClient, trpcClient } from "@/lib/trpc";
import { passwordList } from "./password-list";
import * as Passwords from "./implementation/passwords";

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({ message: Schema.NonEmptyString }),
);

const mutate = <A>(write: () => Promise<A>) =>
  Effect.tryPromise({
    try: write,
    catch: (cause) =>
      new Passwords.PasswordFailure({
        cause,
        message:
          Option.getOrUndefined(decodeFailure(cause))?.message ??
          "The server could not confirm the change. Refresh the list before trying again.",
      }),
  });

const change = Passwords.make({
  create: (name) =>
    mutate(() => trpcClient.appPasswords.create.mutate({ name })),
  revoke: (id) => mutate(() => trpcClient.appPasswords.revoke.mutate({ id })),
  refresh: (queryKey) =>
    Effect.tryPromise({
      try: () =>
        queryClient.invalidateQueries(
          { queryKey, exact: true },
          { throwOnError: true },
        ),
      catch: (cause) =>
        new Passwords.PasswordFailure({
          cause,
          message:
            "The password list could not be refreshed. Save any new password before reloading this page.",
        }),
    }),
});

type State =
  | { kind: "ready" | "busy" }
  | { kind: "failed" | "stale"; message: string };

export function usePasswordChange() {
  const [mutation] = useState(() => Atom.fn(change));
  const submit = useAtomSet(mutation, { mode: "promiseExit" });
  const [state, setState] = useState<State>({ kind: "ready" });
  const run = async (command: Passwords.Command) => {
    setState({ kind: "busy" });
    const exit = await submit({ command, reactivityKeys: passwordList });
    if (Exit.isFailure(exit)) {
      const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
      setState({
        kind: "failed",
        message:
          failure?.message ??
          "The change could not be confirmed. Refresh the list before trying again.",
      });
      return false;
    }
    if (Result.isFailure(exit.value)) {
      setState({ kind: "stale", message: exit.value.failure.message });
      return false;
    }
    setState({ kind: "ready" });
    return true;
  };
  return {
    run,
    busy: state.kind === "busy",
    stale: state.kind === "stale",
    error:
      state.kind === "failed" || state.kind === "stale" ? state.message : null,
  };
}
