import * as Schema from "effect/Schema";

export class BatchWriteFailure extends Schema.TaggedError<BatchWriteFailure>()(
  "BatchWriteFailure",
  { size: Schema.Number, cause: Schema.Defect() },
) {}
