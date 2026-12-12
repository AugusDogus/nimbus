---
name: wrdn-effect-schema-boundaries
description: Decode untrusted input once with Effect Schema at the boundary.
---

Choose a schema for the actual wire representation. Use `Schema.fromJsonString` for encoded JSON. Compile the decoder once at module scope and keep the decoded value typed through the domain.

```ts
const Config = Schema.Struct({ endpoint: Schema.String });
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(Config));
```

Use `Schema.is` for a guard when classification is the whole operation. Map failures to a tagged error with the original cause. Validate lookup keys against own properties. Avoid double casts, shape probing and repeated decoding. See `packages/api/src/filesystem-failure.ts`.
