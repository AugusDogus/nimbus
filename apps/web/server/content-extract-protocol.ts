/**
 * Messages between the indexer and its extraction process (content-extract.child.ts): one JSON
 * object per line. Kept apart from the extractors' pool so the child loads only this and the
 * readers.
 */
import type { DocumentText } from "@nimbus/documents/document-text";
import { z } from "zod";
import type { ContentFormat } from "./content-format";

/** A file to read: a path the process can open, its format, and the characters to keep. */
export type ExtractRequest = {
  path: string;
  format: Extract<ContentFormat, { reader: "document" | "sheet" }>;
  limit: number;
};

/** What reading a file gave: its text, or why there is none. */
export type ExtractReply =
  | DocumentText
  | { type: "timeout"; message: string }
  | { type: "failed"; message: string };

const requestSchema = z.object({
  path: z.string().min(1),
  format: z.discriminatedUnion("reader", [
    z.object({
      reader: z.literal("document"),
      format: z.enum(["docx", "pptx", "odp", "odt", "rtf", "doc", "ppt"]),
    }),
    z.object({
      reader: z.literal("sheet"),
      format: z.enum(["xlsx", "xlsm", "xls", "ods"]),
    }),
  ]),
  limit: z.number().int().positive(),
});

const replySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), partial: z.boolean() }),
  z.object({ type: z.literal("too-large") }),
  z.object({ type: z.literal("encrypted") }),
  z.object({ type: z.literal("damaged") }),
  z.object({ type: z.literal("timeout"), message: z.string() }),
  z.object({ type: z.literal("failed"), message: z.string() }),
]);

function parse<T>(schema: z.ZodType<T>, line: string): T | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const ContentExtractProtocol = {
  /** A request is a path and a format; anything longer is not one. */
  maxRequestChars: 64 * 1024,
  /** A reply holds at most a million characters of text, escaped. */
  maxReplyChars: 16 * 1024 * 1024,
  request: (request: ExtractRequest) => `${JSON.stringify(request)}\n`,
  reply: (reply: ExtractReply) => `${JSON.stringify(reply)}\n`,
  parseRequest: (line: string): ExtractRequest | null =>
    parse(requestSchema, line),
  parseReply: (line: string): ExtractReply | null => parse(replySchema, line),
} as const;
