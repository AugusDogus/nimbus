---
name: wrdn-effect-raw-fetch-boundary
description: Replace raw fetch calls in migrated services with Effect HTTP clients.
---

Use `HttpClient` and `HttpClientRequest` from `effect/http` for outbound calls. Acquire the client from the environment, scope the response body, and decode the wire data once. Give a third-party SDK that requires fetch a small adapter in the owning package. Use a fresh client layer for a custom transport. In tests provide a local server or injected client. Keep browser, worker and HTTP handler entry points distinct from outbound service calls.
