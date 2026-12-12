---
name: warden-security-review
description: Triage a requested Warden review of Nimbus changes.
---

Use the approved local tooling and specific changed paths. Keep reports outside the checkout. Check each finding against the actual caller, grant, path confinement and data returned. Confirm how denial is tested and whether errors disclose host paths or credentials. Report verified impact and the smallest regression test. State any missing coverage. Scanning with an external service requires authorization to share source.
