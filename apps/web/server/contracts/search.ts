import * as Schema from "effect/Schema";
import type { SearchInbound, SearchOutbound } from "../search-protocol";

export class SearchFailure extends Schema.TaggedError<SearchFailure>()(
  "SearchFailure",
  {
    code: Schema.Literals([
      "CLIENT_CLOSED_REQUEST",
      "TOO_MANY_REQUESTS",
      "TIMEOUT",
      "SERVICE_UNAVAILABLE",
      "INTERNAL_SERVER_ERROR",
    ]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export type Reply = Extract<SearchOutbound, { id: number }>;
export type Request = Exclude<
  Extract<SearchInbound, { id: number }>,
  { type: "cancel" }
>;
