import * as Schema from "effect/Schema";

export class ProcessFailure extends Schema.TaggedError<ProcessFailure>()(
  "ProcessFailure",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
