import type { Bootstrap } from "../../client/bootstrap";

/**
 * What the server sends with a page, decided before any app code runs: signed-in pages without
 * a session go straight to sign-in, as the server-rendered pages did; others carry the data
 * their first render needs.
 */
export type PageBootstrap =
  | { kind: "redirect"; location: string }
  | {
      kind: "page";
      data: Bootstrap;
      requests: string[];
      /** For a folder, what it holds; null for other pages. */
      folder: FolderHolds | null;
    };

/**
 * What a folder holds, as far as its placeholder needs to know: folders and files both, which a
 * listing grouped by type titles as two groups, or one type only, which it leaves untitled (see
 * `ListSections.byType`).
 */
export type FolderHolds = "both" | "one-type";
