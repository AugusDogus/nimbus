import { EditLimits } from "@/lib/edit-limits";
import type { FileKind } from "@/lib/file-kind";
import { decodeCp437 } from "./cp437";

/** The first bytes of a file, decoded for the text viewer and editor. */
export type TextContent =
  | {
      type: "text";
      text: string;
      /**
       * Total size on the server, which may exceed what was loaded; what was loaded when the
       * server does not know it, such as for a file read out of an archive.
       */
      size: number;
      /** True when only the first `TEXT_LIMIT` bytes were loaded. */
      truncated: boolean;
      /**
       * `utf-16` when a byte order mark says so; `cp437` for DOS text that is not valid UTF-8;
       * `binary-plist` for a binary property list, shown as the XML property list it stands for.
       * `other` when the bytes are not valid UTF-8: the text then shows replacement characters.
       * Saving writes UTF-8, which would replace the original bytes, so only UTF-8 text can be
       * edited.
       */
      encoding: "utf-8" | "utf-16" | "cp437" | "binary-plist" | "other";
      etag: string | null;
    }
  | { type: "binary"; size: number }
  /** A file whose name says nothing, which the server found not to be text. */
  | { type: "not-text" };

/** What a preview loads, which is also the largest file the editor opens. */
export const TEXT_LIMIT = EditLimits.open;

/** The whole file's size, or null when the server sent part of it without knowing it. */
const totalSize = (response: Response, loaded: number) => {
  const range = /\/(\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
  if (!range) return loaded;
  return range[1] === "*" ? null : Number(range[1]);
};

/** NUL bytes never occur in UTF-8 text; their presence means a binary file. */
const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0);

const isBinaryPlist = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes.subarray(0, 8)) === "bplist00";

/** The UTF-16 byte order a leading byte order mark names, or null. */
const utf16Order = (bytes: Uint8Array) =>
  bytes[0] === 0xff && bytes[1] === 0xfe
    ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff
      ? "utf-16be"
      : null;

export const TextContent = {
  /**
   * Load the start of the file at `url`, decoded as its `kind` needs. For a file whose name says
   * nothing, the server decides from its first bytes whether it is text: anything not served as
   * text/plain, including a link's refusal to send bytes it cannot preview, is `not-text`. On a
   * public link this request is the counted view, so it takes no abort signal: a view mounted
   * again while it loads, as React's StrictMode does in development, waits for the same request
   * instead of sending another that counts again.
   */
  async load(url: string, kind?: FileKind): Promise<TextContent> {
    const sniffed = kind?.type === "unknown";
    const response = await fetch(url, {
      headers: { Range: `bytes=0-${TEXT_LIMIT - 1}` },
      cache: "no-store",
    });
    const etag = response.headers.get("etag");
    if (
      sniffed &&
      // 403: a link refuses bytes it cannot preview. 415: an archive's entry is not text.
      (response.ok || response.status === 403 || response.status === 415) &&
      !response.headers.get("content-type")?.startsWith("text/plain")
    ) {
      await response.body?.cancel();
      return { type: "not-text" };
    }
    if (
      response.status === 416 &&
      response.headers.get("content-range") === "bytes */0"
    )
      return {
        type: "text",
        text: "",
        size: 0,
        truncated: false,
        encoding: "utf-8",
        etag,
      };
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? "This file no longer exists. Refresh the folder to see its current contents."
          : "The preview could not be loaded. The file is unchanged; download it to open it on your device.",
      );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const total = totalSize(response, bytes.byteLength);
    const size = total ?? bytes.byteLength;
    const truncated = total === null || total > bytes.byteLength;
    if (isBinaryPlist(bytes)) {
      const { binaryPlistToXml } = await import("./binary-plist");
      // Its index is at its end, so only a whole one reads.
      const xml = truncated ? null : binaryPlistToXml(bytes);
      return xml === null
        ? { type: "binary", size }
        : {
            type: "text",
            text: xml,
            size,
            truncated,
            encoding: "binary-plist",
            etag,
          };
    }
    const utf16 = utf16Order(bytes);
    if (utf16)
      return {
        type: "text",
        // The byte order mark is dropped: UTF-16 text is never saved back.
        text: new TextDecoder(utf16).decode(bytes, { stream: truncated }),
        size,
        truncated,
        encoding: "utf-16",
        etag,
      };
    if (looksBinary(bytes)) return { type: "binary", size };
    const decode = (fatal: boolean) =>
      // Streaming mode holds back a multi-byte character cut by the range. A byte order mark
      // stays in the text, so saving writes it back.
      new TextDecoder("utf-8", { fatal, ignoreBOM: true }).decode(bytes, {
        stream: truncated,
      });
    try {
      return {
        type: "text",
        text: decode(true),
        size,
        truncated,
        encoding: "utf-8",
        etag,
      };
    } catch {
      if (kind?.type === "dos-text")
        return {
          type: "text",
          text: decodeCp437(bytes),
          size,
          truncated,
          encoding: "cp437",
          etag,
        };
      return {
        type: "text",
        text: decode(false),
        size,
        truncated,
        encoding: "other",
        etag,
      };
    }
  },
} as const;
