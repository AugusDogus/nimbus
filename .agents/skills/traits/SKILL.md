---
name: traits
description: Review a Nimbus change locally against the project's Effect coding preferences, or update those preferences when requested.
---

# Local Traits review

Run `bun run traits:show` at the root. It uses the installed Crosshatch Traits parser to print the project's approved criteria, including the applicability of each one.

Read the changed code and its callers. For each applicable trait, check the behavior and the tests against its requirement. Run `bun run lint` for the machine checks. Cite the trait and the precise code when a violation remains. The parser checks the rules themselves. It does not evaluate code.

Executor and the repository's Effect guide have priority. Skip rules outside their stated scope. Use local review, keeping the source and the review history in the checkout.

When asked to add a preference, check the existing criteria for overlap. Keep one testable idea per Markdown file with a kebab-case name matching the filename. Include a subject, requirement, purpose and any exceptions. Verify it with `bun run traits:check`.
