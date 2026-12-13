import * as Schema from "effect/Schema";

export class WebDavThrottled extends Schema.TaggedError<WebDavThrottled>()(
  "WebDavThrottled",
  { retryAfterSeconds: Schema.Natural },
) {}
