import * as Effect from "effect/Effect";
import type { DriveFailure } from "../contracts/drive";
import type { ReconcileReport } from "../contracts/search-crawler";

// external: Coarse filesystem timestamps can hide a change. Rotate full listings by folder ID.
export const fullListingEvery = 16;

type Folder = [string, number];
type Visit = (
  report: ReconcileReport,
  directory: string,
  id: number,
  mode: "changed" | "full" | "stat",
) => Effect.Effect<Folder[], DriveFailure>;

export const walk = Effect.fn("SearchCrawler.walk")(function* (
  relative: string,
  id: number,
  pass: number | "changed",
  visit: Visit,
) {
  const report: ReconcileReport = {
    folders: 0,
    listed: 0,
    unreadable: 0,
    unreadableFolders: [],
    longestSliceMs: 0,
  };
  const pending: Folder[] = [[relative, id]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [directory, folderId] = next;
    const mode =
      pass === "changed"
        ? "changed"
        : folderId % fullListingEvery === pass % fullListingEvery
          ? "full"
          : "stat";
    const children = yield* visit(report, directory, folderId, mode);
    for (const child of children) pending.push(child);
  }
  return report;
});
