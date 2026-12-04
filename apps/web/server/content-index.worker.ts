// The content index's only writer, in a Bun Worker so its batches never hold the server's event
// loop. Files are read in bounded processes it starts (content-extractors.ts).
import { ContentIndex } from "@nimbus/api/content-index";
import { ContentExtractors } from "./content-extractors";
import { createContentIndexer, type ContentIndexer } from "./content-indexer";
import type {
  ContentIndexInbound,
  ContentIndexOutbound,
} from "./content-index-protocol";
import { reconcileIntervalMs } from "./search-protocol";

declare const self: Worker;

const post = (message: ContentIndexOutbound) => self.postMessage(message);
const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

let stop: (() => Promise<void>) | null = null;
let indexer: ContentIndexer | null = null;

self.onmessage = (event: MessageEvent<ContentIndexInbound>) => {
  const message = event.data;
  switch (message.type) {
    case "start": {
      if (indexer) return;
      const writer = ContentIndex.openWriter(message.database);
      const extractors = ContentExtractors.create();
      const started = createContentIndexer({
        root: message.root,
        writer,
        extractors,
        report: (report) => post({ type: "crawled", report }),
        failed: (error) => post({ type: "failed", message: describe(error) }),
      });
      indexer = started;
      started.start();
      // Catches anything the watcher missed, as the names index's reconciliation does.
      const timer = setInterval(() => started.rescan(), reconcileIntervalMs());
      stop = async () => {
        clearInterval(timer);
        await started.stop();
        extractors.close();
        writer.close();
      };
      return;
    }
    case "changed":
      indexer?.changed(message.path);
      return;
    case "relocated":
      try {
        indexer?.relocated(message.from, message.to);
      } catch (error) {
        post({ type: "failed", message: describe(error) });
      }
      return;
    case "rescan":
      indexer?.rescan();
      return;
    case "pause":
      indexer?.pause(message.ms);
      return;
    case "stop":
      void (stop?.() ?? Promise.resolve()).then(
        () => post({ type: "stopped" }),
        (error: unknown) => {
          post({ type: "failed", message: describe(error) });
          post({ type: "stopped" });
        },
      );
      return;
  }
};
