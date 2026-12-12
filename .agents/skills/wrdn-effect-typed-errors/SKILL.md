---
name: wrdn-effect-typed-errors
description: Keep expected failures in the typed Effect error channel and preserve recovery behavior.
---

Trace the failing operation and identify which caller recovers. Use an existing domain error where it describes the same recovery. For a distinct failure, declare a `Schema.TaggedError` and keep the original cause for local diagnostics. Construct it directly in `Effect.try` or `Effect.tryPromise`. Use a helper only when it performs real classification.

Yield the error directly in a generator. Handle known tags with `Effect.catchTags`. Keep defects and interruption distinct from recoverable failures. Avoid manual tag checks, generic Error construction, rejection chains, and die or orDie conversions. In v4 use `Effect.callback`, `Effect.andThen` and `Effect.timeoutOrElse` where appropriate.

Preserve the original failure semantics. For example, Nimbus treats an unavailable host capacity as optional. A failed index read must fail the storage request. See `packages/api/src/implementation/storage.ts` and its tests.

At a Promise or framework boundary translate to the existing public error and preserve the cause. Keep host paths and secrets out of responses. For an unavoidable boundary exception use a narrow suppression explaining the concrete underlying API.
