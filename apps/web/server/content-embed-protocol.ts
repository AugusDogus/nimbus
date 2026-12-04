/**
 * Messages between Nimbus and its embedding process (content-embed.child.ts): one JSON object
 * per line. Vectors travel as base64 of their float32 bytes, every passage's in one string.
 */
import { z } from "zod";

/** Files' text to cut into passages and embed, or a search's words to embed. */
export type EmbedRequest =
  | { type: "documents"; documents: { id: number; text: string }[] }
  | { type: "query"; text: string };

/** A file's passages, as spans of its text, and their vectors in the same order. */
export type EmbeddedDocument = {
  id: number;
  chunks: { start: number; end: number }[];
  vectors: string;
};

export type EmbedReply =
  | { type: "documents"; documents: EmbeddedDocument[] }
  | { type: "query"; vector: string }
  | { type: "failed"; message: string };

/** The dimensions of the model's vectors (all-MiniLM-L6-v2). */
export const DIMENSIONS = 384;

const requestSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("documents"),
    documents: z.array(z.object({ id: z.number().int(), text: z.string() })),
  }),
  z.object({ type: z.literal("query"), text: z.string() }),
]);

const replySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("documents"),
    documents: z.array(
      z.object({
        id: z.number().int(),
        chunks: z.array(
          z.object({ start: z.number().int(), end: z.number().int() }),
        ),
        vectors: z.string(),
      }),
    ),
  }),
  z.object({ type: z.literal("query"), vector: z.string() }),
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

/** Float32 values as base64 of their bytes, and back; null for bytes that are not whole floats. */
const encode = (values: Float32Array) =>
  Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString(
    "base64",
  );
function decode(base64: string): Float32Array | null {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength % 4 !== 0) return null;
  // Copied, so the floats are aligned whatever the buffer's offset.
  return new Float32Array(new Uint8Array(bytes).buffer);
}

export const ContentEmbedProtocol = {
  /** A request holds at most a few million characters of text, escaped. */
  maxRequestChars: 32 * 1024 * 1024,
  /** A reply holds a few thousand passages' vectors. */
  maxReplyChars: 64 * 1024 * 1024,
  request: (request: EmbedRequest) => `${JSON.stringify(request)}\n`,
  reply: (reply: EmbedReply) => `${JSON.stringify(reply)}\n`,
  parseRequest: (line: string): EmbedRequest | null =>
    parse(requestSchema, line),
  parseReply: (line: string): EmbedReply | null => parse(replySchema, line),
  encode,
  decode,
} as const;
