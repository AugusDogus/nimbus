---
name: graphite
description: Work on an explicitly requested Graphite stack in a checkout already managed by gt.
---

Inspect `gt log short` and the tracked parents before editing. Check `gt --help` against the installed version. Keep each branch independently reviewable and verify a restack against the diff to its new parent. Resolve conflicts in order and rerun affected checks. Submitting a stack can publish several PRs. Confirm the publication scope first. Nimbus uses ordinary Git by default.
