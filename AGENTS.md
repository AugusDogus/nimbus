# Nimbus development

Follow [the Effect guide](docs/effect.md). Executor sets the architecture and lint policy. Apply compatible T3 Code conventions where Executor leaves room. Skills in `.agents/skills` describe the relevant patterns. Run operational workflows only when requested.

- Keep contracts and tagged errors in `src/contracts`, services in `src/implementation`, and host adapters next to their composition root. Import other workspaces only through package exports.
- Use Effect v4 within a migrated capability. Name operations with `Effect.fn`, inject dependencies through `Context.Service` and layers, and keep expected failures typed. Run an Effect once at a Promise boundary. Preserve the original public error, authorization order and interruption behavior.
- Compile schemas at module scope. Infer data types from schemas and implementation types from values. Preserve independent interfaces for services with multiple implementations.
- Keep UI bundles within the existing budgets. Import server contracts by type from the browser. Keep one cache owner per query.
- Write `*.effect.test.ts` with `@effect/vitest` and `it.effect`. Keep Bun-specific integration tests in `*.test.ts`. Test observable behavior including denial, failure, and cleanup. Use Tear models in `*.tear.ts` for concurrent operations. Run `bun run test` for all three suites. Keep other jobs that create files separate from the Bun suite.
- Run `bun run format:check`, `bun run lint`, and `bun run typecheck`. Use the lint script for Effect diagnostics. Add a narrowly explained exception only at a real host boundary.
- Use `bun run traits:show` for local review criteria. The Effect skill supplements Executor. Check the installed versions or run `bun run references` for pinned Effect and Alchemy source.
