---
name: tear
description: Exercise concurrency, ordering and recovery in Nimbus with a deterministic Tear model or replay a failing schedule.
---

# Tear in Nimbus

Read the installed guide in `node_modules/@anomaly/tear/skills/tear/SKILL.md` for the model API. See `packages/api/src/path-locks.tear.ts` for a local host and concurrency assertions. Use fresh, isolated state and the real implementation. Keep the app database and server out of the test.

Run `bun run test:tear` for the CI seed. For a specific failure, run `bun run tear test <file> --replay <token> --twice`. Check that the failing invariant reproduces and keep the smallest regression case. Use an isolated temporary copy for negative controls. Run the original model again before finishing.
