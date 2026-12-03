/**
 * Messages between the server and its thumbnail decoder processes (thumbnail-decode.child.ts),
 * one per frame: a 4-byte little-endian length of what follows, a type byte, then the payload.
 * Kept apart from the decoders' pool so the child loads only this and sharp.
 */

/** What a decoder is asked to draw a thumbnail of: a file by its path, or bytes in memory. */
export type DecodeRequest =
  | { type: "path"; path: string }
  | { type: "bytes"; bytes: Uint8Array };

/** A decoder's answer: the WebP thumbnail, or why there is none. */
export type DecodeReply =
  | { type: "thumbnail"; webp: Uint8Array }
  /** libvips stopped at its own deadline. */
  | { type: "timeout"; message: string }
  | { type: "failed"; message: string };

const requestTypes = { path: 1, bytes: 2 } as const;
const replyTypes = { thumbnail: 1, timeout: 2, failed: 3 } as const;

function frame(type: number, payload: Uint8Array) {
  const bytes = new Uint8Array(5 + payload.byteLength);
  new DataView(bytes.buffer).setUint32(0, payload.byteLength + 1, true);
  bytes[4] = type;
  bytes.set(payload, 5);
  return bytes;
}

const text = (value: string) => new TextEncoder().encode(value);

/**
 * Collects frames from a stream's chunks. A frame announcing more than `maxBytes` is refused:
 * the other side is broken or hostile, and nothing it sends after can be trusted to line up.
 */
function reader(maxBytes: number) {
  let buffered = new Uint8Array(0);
  return {
    /** The frames `chunk` completes, as type and payload, or null past `maxBytes`. */
    push(chunk: Uint8Array): { type: number; payload: Uint8Array }[] | null {
      const joined = new Uint8Array(buffered.byteLength + chunk.byteLength);
      joined.set(buffered);
      joined.set(chunk, buffered.byteLength);
      const frames: { type: number; payload: Uint8Array }[] = [];
      let offset = 0;
      while (joined.byteLength - offset >= 4) {
        const length = new DataView(
          joined.buffer,
          joined.byteOffset + offset,
          4,
        ).getUint32(0, true);
        if (length === 0 || length > maxBytes + 1) return null;
        if (joined.byteLength - offset - 4 < length) break;
        frames.push({
          type: joined[offset + 4] ?? 0,
          payload: joined.slice(offset + 5, offset + 4 + length),
        });
        offset += 4 + length;
      }
      buffered = joined.slice(offset);
      return frames;
    },
  };
}

export const ThumbnailFrames = {
  reader,
  request(request: DecodeRequest) {
    return request.type === "path"
      ? frame(requestTypes.path, text(request.path))
      : frame(requestTypes.bytes, request.bytes);
  },
  reply(reply: DecodeReply) {
    return reply.type === "thumbnail"
      ? frame(replyTypes.thumbnail, reply.webp)
      : frame(replyTypes[reply.type], text(reply.message));
  },
  parseRequest(type: number, payload: Uint8Array): DecodeRequest | null {
    if (type === requestTypes.path)
      return { type: "path", path: new TextDecoder().decode(payload) };
    if (type === requestTypes.bytes) return { type: "bytes", bytes: payload };
    return null;
  },
  parseReply(type: number, payload: Uint8Array): DecodeReply | null {
    if (type === replyTypes.thumbnail)
      return { type: "thumbnail", webp: payload };
    const message = new TextDecoder().decode(payload);
    if (type === replyTypes.timeout) return { type: "timeout", message };
    if (type === replyTypes.failed) return { type: "failed", message };
    return null;
  },
} as const;
