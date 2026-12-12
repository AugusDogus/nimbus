---
name: wrdn-effect-atom-optimistic
description: Review optimistic mutations in React code that already uses Effect Atom.
---

Trace an edit from its setter through the mutation to the exact read rendered by the list. Look for pending maps, captured snapshots, placeholder cleanup and a component reading the original query while writing to the optimistic wrapper. Check how a late response affects a newer edit on the same row. Apply `effect-atom-optimistic-updates` when that race exists. Local form state and independent TanStack Query code are outside this rule.
