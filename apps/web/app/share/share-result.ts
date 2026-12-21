import { queryOptions } from "@tanstack/react-query";
import * as z from "zod/mini";

const entrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(["file", "dir"]),
  size: z.number(),
  mtime: z.number(),
});
const openSchema = z.object({
  entry: entrySchema,
  entries: z.array(entrySchema),
  expiresAt: z.nullable(z.number()),
  mode: z.enum(["download", "view"]),
  /** A shared EPUB's facts, parsed by its preview, which loads apart from the page. */
  book: z.optional(z.unknown()),
  /** The top of a link to several items, listing them. */
  items: z.optional(z.boolean()),
});
const errorSchema = z.object({ error: z.string() });

/**
 * What a public link shows: its listing, a password form, or why it is unavailable. The page
 * and the server that renders it read the same share endpoint and turn its answer into this.
 */
export type ShareResult =
  | ({ kind: "open" } & z.infer<typeof openSchema>)
  | { kind: "locked" }
  | { kind: "unavailable"; message: string };

const resultSchema = z.union([
  z.extend(openSchema, { kind: z.literal("open") }),
  z.object({ kind: z.literal("locked") }),
  z.object({ kind: z.literal("unavailable"), message: z.string() }),
]);

export const ShareResult = {
  /** The share endpoint's answer, from its status and JSON body. */
  fromResponse(status: number, data: unknown): ShareResult {
    if (
      status === 401 &&
      typeof data === "object" &&
      data !== null &&
      "passwordRequired" in data
    )
      return { kind: "locked" };
    if (status < 200 || status > 299) {
      const error = errorSchema.safeParse(data);
      return {
        kind: "unavailable",
        message: error.success
          ? error.data.error
          : "This share could not be loaded.",
      };
    }
    return { kind: "open", ...openSchema.parse(data) };
  },
  /** A result sent with the page, or undefined when it is malformed. */
  parse(value: unknown): ShareResult | undefined {
    const parsed = resultSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  },
  /**
   * The page title for an open link: the shared item's name without its extension, or null
   * before a link is open, so nothing is named before a password. Browsers name a printout or
   * a saved page after the title and add their own extension: a title ending in `.pdf` would
   * make Chrome save the page itself as `….pdf`, which is not the PDF.
   */
  title(result: ShareResult): string | null {
    return result.kind === "open"
      ? result.entry.name.replace(/^(.+)\.[^.\s]+$/, "$1")
      : null;
  },
  /** Whether the page previews a file, with the preview's own code, rather than a listing. */
  previewsFile(result: ShareResult): boolean {
    return result.kind === "open" && result.entry.type === "file";
  },
  /** Whether the page lists a folder, drawing each item's icon with the icons' own code. */
  listsFolder(result: ShareResult): boolean {
    return result.kind === "open" && result.entry.type === "dir";
  },
} as const;

/** The share endpoint for `token`, listing the folder `path` inside it. */
export const shareEndpoint = (token: string) =>
  `/api/share/${encodeURIComponent(token)}`;
export const shareUrl = (token: string, path: string) =>
  `${shareEndpoint(token)}?path=${encodeURIComponent(path)}`;

export const publicShareQuery = (token: string, path: string) =>
  queryOptions({
    queryKey: ["public-share", token, path],
    retry: false,
    queryFn: async () => {
      const response = await fetch(shareUrl(token, path));
      return ShareResult.fromResponse(response.status, await response.json());
    },
  });
