---
name: wrdn-typescript-type-safety
description: Remove TypeScript escape hatches from Nimbus code.
---

Start at the input that lost its type. Decode unknown values or narrow them with a precise guard. Fix the contract or model the missing branch explicitly. Keep inference from a runtime value when possible. Never introduce unsafe assertions, non-null assertions, explicit any, or compiler bypasses. Run the owning typecheck and `bun run lint`.
