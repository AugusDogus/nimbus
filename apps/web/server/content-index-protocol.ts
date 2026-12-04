import type { CrawlReport } from "./content-indexer";
import type { EmbedReport } from "./content-vector-indexer";

/** Messages to the content indexer's worker. */
export type ContentIndexInbound =
  /**
   * Index the drive at `root` (absolute) into the database file `database`, and embed what it
   * holds into the database file `vectors` where the semantic assets are installed.
   */
  | { type: "start"; root: string; database: string; vectors: string }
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
  /** The vector store caught up with the content index. */
  | { type: "embedded"; report: EmbedReport }
  | { type: "embedding-failed"; message: string }
  /** Search by meaning cannot run here, and why: searches inside files match words only. */
  | { type: "meaning-off"; reason: string }
  | { type: "stopped" };
