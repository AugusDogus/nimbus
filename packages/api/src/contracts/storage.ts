import * as Schema from "effect/Schema";

export const FilesystemCapacity = Schema.Struct({
  totalBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  availableBytes: Schema.Natural,
});
export type FilesystemCapacity = typeof FilesystemCapacity.Type;

export const StorageReport = Schema.toStandardSchemaV1(
  Schema.Struct({
    usedBytes: Schema.Natural,
    capacity: Schema.NullOr(FilesystemCapacity),
  }),
);

export class CapacityUnavailable extends Schema.TaggedError<CapacityUnavailable>()(
  "CapacityUnavailable",
  { cause: Schema.Defect() },
) {}

export class UsageUnavailable extends Schema.TaggedError<UsageUnavailable>()(
  "UsageUnavailable",
  { cause: Schema.Defect() },
) {}
