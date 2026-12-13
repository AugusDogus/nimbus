---
name: "sequence-effects-with-gen"
subject: "Dependent steps in an Effect workflow."
requirement: "Use a named Effect.fn generator for a reusable operation, or Effect.gen for local composition. Yield each prerequisite before using its result."
purpose: "A failed prerequisite prevents dependent operations such as a write after a refused permission check."
---
