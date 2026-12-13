import * as Schema from "effect/Schema";
import { extensionPart } from "./open-vsx";

export const themeId = Schema.toStandardSchemaV1(
  Schema.Struct({
    id: Schema.NonEmptyString.check(Schema.isMaxLength(100)),
  }),
);
export const extension = Schema.toStandardSchemaV1(
  Schema.Struct({
    namespace: extensionPart,
    name: extensionPart,
  }),
);
export const search = Schema.toStandardSchemaV1(
  Schema.Struct({
    query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
);

export class IconRequestFailure extends Schema.TaggedError<IconRequestFailure>()(
  "IconRequestFailure",
  { status: Schema.Literals([401, 404, 500]), message: Schema.String },
) {}
