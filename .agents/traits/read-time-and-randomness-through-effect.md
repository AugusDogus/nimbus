---
name: "read-time-and-randomness-through-effect"
subject: "Time, delays and identifiers in Effect business logic."
requirement: "Use Clock, Random or an injected source appropriate to the required security. Use TestClock or explicit synchronization for time-sensitive tests."
purpose: "Tests can advance deadlines and reproduce schedules deterministically."
applicability: "Host adapters can use native clocks and secure identifiers where the protocol requires them."
---
