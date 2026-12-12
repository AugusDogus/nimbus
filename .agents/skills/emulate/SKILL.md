---
name: emulate
description: Test a Nimbus integration against an emulated upstream service.
---

Use an isolated local instance per run and synthetic accounts. Inspect the real protocol and the fixtures already available to the package. Exercise the production adapter with a test endpoint or injected HTTP layer. Check both the returned value and the requests the upstream recorded, including error responses and retries. Scope the instance lifetime to the test. Avoid global fetch patches and live credentials. Executor's hosted emulator control plane is outside Nimbus.
