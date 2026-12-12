import * as Schema from "effect/Schema";

export const createInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  }),
);
export const revokeInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID()),
  }),
);
export const created = Schema.toStandardSchemaV1(
  Schema.Struct({ token: Schema.NonEmptyString }),
);
export const listing = Schema.toStandardSchemaV1(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      createdAt: Schema.Finite,
    }),
  ),
);
