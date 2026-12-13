import * as Schema from "effect/Schema";

export class EditTooLarge extends Schema.TaggedError<EditTooLarge>()(
  "EditTooLarge",
  { maxBytes: Schema.Number },
) {}

export class EditConflict extends Schema.TaggedError<EditConflict>()(
  "EditConflict",
  {},
) {}
