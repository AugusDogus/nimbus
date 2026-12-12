# Migrating Nimbus to Effect v4

Migrate one capability at a time behind the existing API. The first example is the storage report requested by the file browser. The remaining steps below are proposed work.

## Storage report

1. The tRPC procedure in `packages/api/src/routers.ts` checks administrator access before reading storage. It validates the result with the Standard Schema adapter in `contracts/storage.ts`. The response is still `{ usedBytes, capacity }`.
2. `implementation/storage.ts` reads the index and then the host capacity using an injected service. A failed index read fails the request. Capacity is optional on unsupported filesystems, and the browser already understands `null`.
3. `storage.ts` provides the live layer. Only the outer adapter restores the worker error expected by tRPC. The host call in `filesystem-capacity.ts` uses Node's bigint statfs because Effect FileSystem does not expose available blocks. WebDAV and upload code can still call the existing Promise API.
4. `implementation/storage.effect.test.ts` replaces the service to exercise failures deterministically. `drive-usage.test.ts` covers the tRPC boundary and real index. `filesystem-failure.test.ts` checks classification and path redaction.

## Order of work

| Capability | What to preserve before switching callers |
| --- | --- |
| Search worker and watcher | Request IDs, per-caller limits, cancellation, timeouts, shutdown and worker replacement. Scope listeners and timers to their owner. |
| Drive reads and metadata | Grant checks, path confinement, symlink refusal, descriptor lifetimes and existing tRPC, MCP and WebDAV responses. |
| Uploads, moves, versions and trash | Reservations across filesystems, lock order, atomic publication, rollback and recovery after a killed process. Run the crash tests for each write path. |
| Background indexing, previews and document workers | Process isolation, memory limits, cancellation, bounded concurrency and search relevance. Measure representative workloads before switching. |
| Auth, sharing and public routes | Existing sessions, OAuth flows, scope checks, cookie behavior and public error redaction. Keep library-required Zod and Promise adapters at the edge. |
| Browser | Measure a single route first. Keep Effect out of shared startup chunks until the existing budgets pass. Test overlapping writes and failed refreshes before moving any query to Atom. |

Keep compatible transports during the migration. A service with several callers should own the shared behavior. Avoid a second implementation or a runtime per helper. For a stateful service, acquire resources in a scoped layer and release them on shutdown. Delete the previous adapter when its last caller moves.

## Checks

Run `bun run test:effect` for the Effect suite and `bun test ./packages/api/src/drive-usage.test.ts` for the first integration boundary. `bun run test` runs both runners. Node 24 is the CI runtime for Vitest. The Bun suite guards against repo writes, so finish builds and typechecks before starting it.

For client and shared dependency changes, run the production build, `bun scripts/page-modules.ts` and `bun scripts/first-load-js.ts --budget scripts/first-load-js-budget.json`. Inspect `apps/web/node_modules/.cache/nimbus-chunk-modules-build.json` to locate new browser dependencies.

## Upstream sources

The reference checkouts are optional and ignored by Git and Docker. Use the revisions below to compare source when refreshing a rule. Builds and checks use the vendored rules and locked packages.

| Checkout under `.reference/` | Source | Used here |
| --- | --- | --- |
| `executor-main` | [Executor main](https://github.com/UsefulSoftwareCo/executor/tree/5d84c58647e3544b28347e23ac4a7b8a72c8f722) | All 35 plugin rules and the 21 development skills from `.agents/skills`, `.skills` and `.claude/skills`. The client wrapper uses its declared skill name. Older examples and operational guidance are adapted for Nimbus. |
| `executor` | [Executor v2](https://github.com/UsefulSoftwareCo/executor/tree/e655f5d664485b428cbccf89a25760a6dbcf5d61) | Effect 4.2.1, contract and implementation split, host boundaries, the v2 plugin and the in-process browser test rule. |
| `t3code` | [T3 Code](https://github.com/pingdotgg/t3code/tree/76e301134511cbdeb6853b00bab3c954e634e276) | Service shape, named operations, 22 compatible JS rules and the enabled Effect diagnostics from its Vite config. |

The original JS plugin is in `scripts/oxlint-plugin-executor*`. The raw fetch rule uses Nimbus package and server paths. The v2 and T3 plugins in `scripts/oxlint-plugins` use JavaScript with upstream types stripped, relative imports rewritten to `.mjs`, and the v2 plugin renamed to avoid collisions. License notices live alongside them.

The repository-wide checks cover Effect misuse, cross-package imports and Nimbus's existing type safety rules. The stricter rules apply to contracts, implementation, infrastructure, Effect tests and explicitly migrated files in `.oxlintrc.jsonc`. Move code into those directories or extend that list when migrating a capability. The existing Fluid sidebar retains its vendor ref cast. Executor's hosted app, custom journey harness and proof registry checks and T3-specific product and mobile rules depend on systems absent here.
