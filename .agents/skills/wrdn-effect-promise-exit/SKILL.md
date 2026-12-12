---
name: wrdn-effect-promise-exit
description: Handle a failed Effect Atom mutation in a React event handler.
---

Confirm the handler uses `useAtomSet` from `@effect/atom-react`. For a mutation with local failure handling, use `{ mode: "promiseExit" }` and branch on `Exit.isFailure(exit)`. Use `Exit.findErrorOption` to match expected errors, show safe copy, release busy state and return before dependent writes. Read `exit.value` only on success. Keep unrelated browser callbacks separate.
