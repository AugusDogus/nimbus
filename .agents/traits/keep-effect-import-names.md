---
name: keep-effect-import-names
subject: Effect modules with names shared by native globals.
requirement: Keep the exported name when importing an Effect module such as Array. Qualify the native counterpart with globalThis where both are used.
purpose: Readers can tell which implementation a call uses without tracing aliases.
---
