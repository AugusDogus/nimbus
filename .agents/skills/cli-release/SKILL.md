---
name: cli-release
description: Check the contents and user-facing notes of a Nimbus release when requested.
---

Read `docs/updates.md`, `scripts/release-bundle.ts`, and the release jobs in `.github/workflows/ci.yml`. Identify the channel, source commit, runtime requirements and changes since the previous release. Write user-visible notes in terms of actions, compatibility and recovery. Confirm that the smoke test exercised the same artifact that would be signed. Keep signing, publishing and deployment separate from local verification. Executor's npm Changesets process applies only to its CLI.
