import * as Schema from "effect/Schema";

export class IndexingFailure extends Schema.TaggedError<IndexingFailure>()(
  "IndexingFailure",
  { cause: Schema.Defect() },
) {}
