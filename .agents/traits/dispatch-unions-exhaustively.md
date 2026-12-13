---
name: "dispatch-unions-exhaustively"
subject: "Branching on a domain union in an Effect implementation."
requirement: "Handle each case explicitly with the union matcher or Match.exhaustive. Keep the existing transport discriminants at adapters."
purpose: "Adding a case identifies every incomplete handler during type checking."
---
