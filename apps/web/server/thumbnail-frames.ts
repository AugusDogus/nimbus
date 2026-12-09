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
  // Chunks are kept as they come and joined once a frame is complete: a frame of many MB
  // arrives in many chunks, and joining at every chunk would copy it over and over.
  const chunks: Uint8Array[] = [];
  let buffered = 0;
  /** The length of the frame being read, once its prefix is in. */
  let expected: number | null = null;

  /** Removes and returns the next `count` buffered bytes; `count` is at most `buffered`. */
  function take(count: number) {
    const bytes = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const head = chunks[0];
      if (!head) break;
      const used = Math.min(head.byteLength, count - filled);
      bytes.set(head.subarray(0, used), filled);
      filled += used;
      if (used === head.byteLength) chunks.shift();
      else chunks[0] = head.subarray(used);
    }
    buffered -= count;
    return bytes;
  }

  return {
    /** The frames `chunk` completes, as type and payload, or null past `maxBytes`. */
    push(chunk: Uint8Array): { type: number; payload: Uint8Array }[] | null {
      chunks.push(chunk);
      buffered += chunk.byteLength;
      const frames: { type: number; payload: Uint8Array }[] = [];
      for (;;) {
        if (expected === null) {
          if (buffered < 4) break;
          const length = new DataView(take(4).buffer).getUint32(0, true);
          if (length === 0 || length > maxBytes + 1) return null;
          expected = length;
        }
        if (buffered < expected) break;
        const body = take(expected);
        expected = null;
        frames.push({ type: body[0] ?? 0, payload: body.subarray(1) });
      }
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
