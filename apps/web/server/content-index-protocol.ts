import type { CrawlReport } from "./content-indexer";

/** Messages to the content indexer's worker. */
export type ContentIndexInbound =
  /** Index the drive at `root` (absolute) into the database file `database`. */
  | { type: "start"; root: string; database: string }
  /** A watcher event, by absolute path. */
  | { type: "changed"; path: string }
  /** Nimbus moved `from` to `to`, drive paths. */
  | { type: "relocated"; from: string; to: string }
  /** The watcher lost events: crawl again. */
  | { type: "rescan" }
  /** The server is busy: read nothing for `ms`. */
  | { type: "pause"; ms: number }
  /** Finish the file being read, write what was read and close. */
  | { type: "stop" };

/** Messages from the content indexer's worker. */
export type ContentIndexOutbound =
  | { type: "crawled"; report: CrawlReport }
  | { type: "failed"; message: string }
  | { type: "stopped" };
