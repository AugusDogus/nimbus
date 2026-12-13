import * as Schema from "effect/Schema";

export class HandoverRefusal extends Schema.TaggedError<HandoverRefusal>()(
  "HandoverRefusal",
  {
    kind: Schema.Literals([
      "busy",
      "unknown-release",
      "not-ready",
      "update-failed",
    ]),
    message: Schema.String,
  },
) {}

const staging = Schema.String.check(Schema.isStartingWith("/"));
const base64 = Schema.String.check(Schema.isBase64());

export const InstallerRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("stage"),
    staging,
    source: Schema.String,
    manifest: base64,
    signature: base64,
  }),
  Schema.Struct({ kind: Schema.Literal("clean"), staging }),
  Schema.Struct({
    kind: Schema.Literal("fetch"),
    staging,
    source: Schema.String,
  }),
]);

export type InstallerRequest = typeof InstallerRequest.Type;

const manifestAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  manifest: base64.check(Schema.isMaxLength(128 * 1024)),
  signature: base64.check(Schema.isMaxLength(8 * 1024)),
});

export const InstallerAnswer = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), name: Schema.String }),
  manifestAnswer,
  Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
]);

export type InstallerAnswer = typeof InstallerAnswer.Type;
export const hasManifest = Schema.is(manifestAnswer);

export const decodeInstallerRequest = Schema.decodeEffect(
  Schema.fromJsonString(InstallerRequest),
);
export const decodeInstallerAnswer = Schema.decodeEffect(
  Schema.fromJsonString(InstallerAnswer),
);
