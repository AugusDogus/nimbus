# Effect v4 in Nimbus

Nimbus uses Effect 4.2.1 behind the existing tRPC, HTTP, WebDAV, MCP and tus interfaces. Executor is the primary reference. T3 Code supplies compatible rules and service conventions.

## Where code belongs

Define external data in `contracts/` with Effect Schema, infer the TypeScript types and compile decoders at module scope. Pass Standard Schema validators to tRPC where it accepts them. Keep library schemas at endpoints that use Zod parsing or share existing validators.

Put operations in `implementation/`. Name reusable effects with `Effect.fn`. Use a `Context.Service` and a layer for dependencies shared across operations. Keep request data explicit. A stateful factory owns its instance's queues and counters. Acquire resources in the scope that owns their lifetime.

Run an operation at the outer adapter. For example, `files.list` passes its input to `implementation/listing.ts`. The drive layer supplies filesystem operations, and `drive-runtime.ts` converts tagged refusals to tRPC errors while preserving host failures for the existing error middleware. Public endpoints redact internal paths and causes. Keep Bun worker messages, SQLite transactions, native descriptors, streams and third-party callbacks in their host adapters.

## Ownership and invariants

| Area | Implementation | Behavior to preserve |
| --- | --- | --- |
| Storage | API `storage` and `filesystem-capacity` | Require admin access. Fail a missing index read. Report unknown capacity as null on unsupported filesystems. |
| Sessions and links | API `session` and `access`, server `links` | Validate identities, recheck sessions on streams, invalidate grants by epoch and hide inactive link owners. Grant and link creation lock the item before taking a sharing scope. A policy change waits for active shares and refuses to commit while another server could still grant access during an update or rollback. |
| Directory and text reads | API `drive`, `listing` and `text` | Refuse symlinks, check visibility before bulk stats, keep the two listing modes consistent and close descriptors on every exit. |
| Writes | API `mutations`, `staged-file`, `versions` and `changes` | Check WebDAV locks and preconditions under the path grant. Protect publication, version rollback and journal settlement from interruption. Retain recovery evidence when rollback fails. |
| Uploads | Server `reservations` and `uploads` | Use the tighter known free-space floor and reserve pending bytes atomically. Recheck the owner under the current folder lock. Share publishing and completion markers across signed-in and public tus uploads. |
| Search and indexing | Server `search-requests`, `file-watcher`, `process-pool` and `content-index.worker.ts` | Bound admission, drop stale replies, cancel timed-out work, drain subscriptions before their indexes and isolate document, embedding and thumbnail jobs in limited subprocesses. |
| WebDAV and MCP | Server `webdav-*`, `mcp-*` and API tool operations | Count guesses before verification. Check WebDAV preconditions inside the mutation scope. Recheck grants and user access for each streamed ZIP member. |
| Libraries and previews | Server library, media, preview and thumbnail services | Recheck device access after opening a file. Bound decoder concurrency. Release descriptors on cancellation. |
| Accounts and settings | Server auth hooks, audit, preferences, mail and appearance services | Retain Better Auth callback contracts and transactional ordering. Release reservations on failed verification. Never expose an internal cause in a public response. |
| Startup and maintenance | Server `server-lifecycle`, `readiness`, `backups` and database adapter | Back up existing databases before migrations. Share one scheduled or manual backup and hold the file lock until cleanup. Stop search before waiting for the content index to flush. |
| Upgrades | Server supervisor, updater, installer and release verification | Serialize operations using the update account. Verify signatures, image compatibility and the copied tree before publication. Keep supervisor messages compatible with draining workers. |
| WebDAV passwords | API `app-passwords` and the settings dialogs | Hash tokens before storage. Reveal each secret once. Each lazy dialog has its own Atom action with a Promise Exit. TanStack Query owns the list. A failed refresh after a successful write must not prompt a duplicate mutation. |

Use the Effect entry point when composing operations. Promise exports support framework callbacks and existing callers. Keep transaction bodies synchronous and scope interrupted workers, file handles and reservations to the operation that owns them. An expected cleanup failure belongs in the error channel. Use a best-effort cleanup only when its failure must preserve an earlier result, such as after publishing a verified release.

The browser imports API types without pulling server code into startup chunks. Open the WebDAV password dialog to load the Atom runtime. Existing query caches, pure indexing algorithms and native I/O loops keep their own responsibilities. The tus locker must retain its lock across the protocol handler's HEAD handoff.

## Verification

Run `bun run format:check`, `bun run lint`, `bun run typecheck --force` and `bun run test`. Finish other jobs that write to the checkout before the Bun test guard starts. The test command runs Bun integration and crash recovery tests, Effect service tests and Tear. CI uses Node 24. To exercise vector search with local Alchemy assets, run `bun run infra:assets` and then `NIMBUS_SEMANTIC_DIR="$PWD/.alchemy/nimbus-semantic" bun run test`.

- `bun run test:effect` runs the `@effect/vitest` suite. File details and version reads must authorize the normalized path before inspecting any component on disk.
- `bun run test:tear` runs 200 deterministic schedules against real path locks. The model checks that overlapping writes stay exclusive during rename, recovery and restore and that the queue drains. Reproduce a failure with `bun run tear test packages/api/src/path-locks.tear.ts --replay <token> --twice`.
- `bun run hooks:install` enables pre-commit checks. The hook extracts the index to a temporary directory and runs formatting and lint checks using the checkout's dependencies. Run `bun install --frozen-lockfile` after dependency changes.
- `bun run lint` validates the local review criteria with the Traits parser. Use `bun run traits:show` to apply them during review. No model provider is configured. Oxlint enforces the automated rules, including compatible Ultracite correctness and anti-slop checks. Executor retains precedence over upstream style and module conventions.
- `bun run typecheck` runs the pinned `tsrs` build supplied by `@effect/tsgo` in all four projects. Oxlint uses the Effect wrapper's type-aware diagnostics.

Run `bun run build`, `bun scripts/page-modules.ts` and `bun scripts/first-load-js.ts --budget scripts/first-load-js-budget.json` for browser changes. Inspect `apps/web/node_modules/.cache/nimbus-chunk-modules-build.json` for unexpected dependencies. Run production Playwright flows with `CI=true bun run test:e2e` and the relevant spec names.

Use `bun run bench:files --only=list,safepath` to check listing performance. The native adapter batches up to 64 outstanding stats. Per-entry fibers were slower in the 50,000-entry benchmark. One local before/after run measured warm medians of 269 and 195 ms and maximum event-loop stalls of 51 and 67 ms. Check both latency and stalls when tuning this loop. These measurements depend on the host and workload.

## Upstream sources

Run `bun run references` for local Effect 4.2.1 and Alchemy 2.0.0-beta.88 sources. The script verifies the pinned commits and leaves existing checkouts intact. Kit Langton’s [Effect skill](https://github.com/kitlangton/skills/tree/71195e36024ebd2e66c5beac946e81eafd5abc43/skills/effect) supplements this guide. Use inferred schema types and existing Nimbus exports where examples differ. The Nimbus criteria in `.agents/traits` draw on [effect-traits](https://github.com/devinjameson/effect-traits/tree/b85cebcae094f12fb21252d480bb024a2ad29349).

The effect-traits plugin in `scripts/oxlint-plugins/effect-traits.mjs` bundles the upstream `keep-effect-import-names` and `use-named-combinators` rules and their shared helpers with Bun. Run the upstream rule tests when refreshing the plugin. Seven criteria come directly from the revision above. The others reflect Nimbus service boundaries, tests and host exceptions.

The reference checkouts are optional and ignored by Git and Docker. Use the revisions below to compare source when refreshing a rule. Builds and checks use the vendored rules and locked packages.

| Checkout under `.reference/` | Source | Used here |
| --- | --- | --- |
| `executor-main` | [Executor main](https://github.com/UsefulSoftwareCo/executor/tree/5d84c58647e3544b28347e23ac4a7b8a72c8f722) | All 35 plugin rules and the 21 development skills from `.agents/skills`, `.skills` and `.claude/skills`. The client wrapper uses its declared skill name. Older examples and operational guidance are adapted for Nimbus. |
| `executor` | [Executor v2](https://github.com/UsefulSoftwareCo/executor/tree/e655f5d664485b428cbccf89a25760a6dbcf5d61) | Effect 4.2.1, contract and implementation split, host boundaries, the v2 plugin and the in-process browser test rule. |
| `t3code` | [T3 Code](https://github.com/pingdotgg/t3code/tree/76e301134511cbdeb6853b00bab3c954e634e276) | Service shape, named operations, 22 compatible JS rules and the enabled Effect diagnostics from its Vite config. |

The original JS plugin is in `scripts/oxlint-plugin-executor*`. The raw fetch rule uses Nimbus package and server paths. The v2 and T3 plugins in `scripts/oxlint-plugins` use JavaScript with upstream types stripped, relative imports rewritten to `.mjs`, and the v2 plugin renamed to avoid collisions. License notices live alongside them.

The repository-wide checks cover Effect misuse, cross-package imports and Nimbus's existing type safety rules. The stricter rules apply to contracts, implementation, infrastructure, Effect tests and explicitly migrated files in `oxlint.config.ts`. Move code into those directories or extend that list when migrating a capability. The existing Fluid sidebar retains its vendor ref cast. Executor's hosted app, custom journey harness (including its settling helpers) and proof registry checks and T3-specific product and mobile rules depend on systems absent here.
