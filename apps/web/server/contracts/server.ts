import * as Schema from "effect/Schema";

export class ServerFailure extends Schema.TaggedError<ServerFailure>()(
  "ServerFailure",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
