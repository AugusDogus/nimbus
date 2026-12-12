---
name: effect-http-testing
description: Verify Effect HTTP boundaries using a local server and an injected client.
---

For Effect v4, inspect `effect/http` and `effect/http-api` in the pinned dependency. Use `it.effect` and a scoped test server on an ephemeral port. Build the handler layer with its real dependencies or narrow test services. Provide the server to the test client and use relative URLs when the client supplies the origin. Keep timeouts deterministic with the test clock.

Exercise the public endpoint with `HttpClient`. Check status, headers, decoded body, authorization and the absence of internal details on error. Include a failure path that verifies the operation did not change data. For Bun-native HTTP and tRPC entry points, keep the existing Bun integration tests alongside the Effect suite.
