import * as Schema from "effect/Schema";

export class ProcessFailure extends Schema.TaggedError<ProcessFailure>()(
  "ProcessFailure",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class ProcessStartFailure extends Schema.TaggedError<ProcessStartFailure>()(
  "ProcessStartFailure",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}
