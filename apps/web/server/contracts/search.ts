import type { SearchInbound, SearchOutbound } from "../search-protocol";
export { SearchFailure } from "@nimbus/api/search-service";

export type Reply = Extract<SearchOutbound, { id: number }>;
export type Request = Exclude<
  Extract<SearchInbound, { id: number }>,
  { type: "cancel" }
>;
