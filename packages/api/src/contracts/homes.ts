import * as Schema from "effect/Schema";

export const HomeContainer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ready"),
    path: Schema.String,
    created: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("refused"), message: Schema.String }),
]);
export type HomeContainer = typeof HomeContainer.Type;

export const HomeProvisioning = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("created"), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("existing"), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
]);
export type HomeProvisioning = typeof HomeProvisioning.Type;

export class InvalidHomeContainer extends Schema.TaggedError<InvalidHomeContainer>()(
  "InvalidHomeContainer",
  { message: Schema.String },
) {}
