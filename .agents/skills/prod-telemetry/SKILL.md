---
name: prod-telemetry
description: Investigate Nimbus service health and regressions with authorized read-only evidence.
---

Check the running revision and time window. Distinguish liveness at `/api/health/live` from readiness at `/api/health`. Correlate a failure with Nimbus logs and operation names. Compare the same operation before and after a change when data permits. Redact paths, personal data, tokens and URLs containing capabilities. Separate observations from suspected causes. Leave server settings and other projects to their owners.
