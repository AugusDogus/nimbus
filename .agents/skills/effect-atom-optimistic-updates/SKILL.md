---
name: effect-atom-optimistic-updates
description: Implement optimistic writes to an Effect Atom query when the client already uses Atom.
---

Wrap the query in `Atom.optimistic` and derive writes with `Atom.optimisticFn` from `effect/reactivity/Atom`. Render the optimistic read. Produce each update from the reducer's current value, including earlier in-flight edits. Retain the loading and failure states. Use a unique temporary key for each new row.

Pass the affected reactivity keys through the real mutation and let the refreshed query settle the write. Handle a failed mutation at the UI boundary with `promiseExit`. Check two rapid writes, a failure during another pending write, and refresh after success. Avoid a second pending list or manual rollback. Keep a single cache owner per query.
