---
name: stack
description: Inspect a Nimbus stack managed with the stack CLI when explicitly requested.
---

Read the PR bases and the current worktree state first. Use `stack status` and `stack doctor` to compare the local stack and remote chain. `stack sync --dry-run <branch>` previews descendant repair after a squash.

Check each proposed base against the intended PR parent. Preserve unrelated commits and worktrees. Show the repair before changing PR bases or publishing rewritten history. Use linear history and force-with-lease for an authorized rewrite. See Executor main's `.agents/skills/stack` for the full command reference.
