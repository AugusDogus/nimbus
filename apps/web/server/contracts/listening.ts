import * as Schema from "effect/Schema";

const millis = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 31_536_000_000 }),
);
export const bookmarks = Schema.Array(millis).check(Schema.isMaxLength(500));
export const ListeningUpdate = Schema.Struct({
  path: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  positionMs: millis,
  speed: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 200 })),
  bookmarks,
});
export type ListeningUpdate = typeof ListeningUpdate.Type;
export const saveListeningInput = Schema.toStandardSchemaV1(ListeningUpdate);
