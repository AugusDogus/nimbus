---
name: effect-client-wrapper
description: Wrap a Promise-based SDK or host facility in an Effect v4 service.
---

Start with `packages/api/src/implementation/storage.ts` and its layer in `packages/api/src/storage.ts`. Declare a `Context.Service` with only the capabilities consumers use. Describe the error channel explicitly. Put resource acquisition in a scoped layer when the client needs cleanup. Read secrets through redacted config.

Keep a third-party client private to the live implementation. If several methods share one SDK boundary, factor a local `use` callback. Pass the interrupt signal where supported. Preserve the cause at the call site.

```ts
const use = <A>(call: (client: Client, signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: (signal) => call(client, signal),
    catch: (cause) => new ClientUnavailable({ cause }),
  });
```

Expose named operations with `Effect.fn("Service.operation")`. Compose them directly and run once at the host boundary. In tests, provide the service through `Effect.provideService` or a layer. Never start a runtime inside an Effect.
