/**
 * Messages between the server and its thumbnail decoder processes (thumbnail-decode.child.ts),
 * one per frame: a 4-byte little-endian length of what follows, a type byte, then the payload.
 * Kept apart from the decoders' pool so the child loads only this and sharp.
 */

/** An image a decoder reads: a file by its path, or bytes in memory. */
export type ImageInput =
  | { type: "path"; path: string }
  | { type: "bytes"; bytes: Uint8Array };

/** What a decoder is asked for. An image input alone asks for its thumbnail. */
export type DecodeRequest =
  | ImageInput
  /** The image's size, orientation and EXIF, read from its header without decoding pixels. */
  | { type: "header"; input: ImageInput };

/** What an image's header says. */
export type ImageHeader = {
  /** Stored size, before its EXIF orientation applies. */
  width: number;
  height: number;
  /** EXIF orientation, 1 to 8; 1 when the image records none. */
  orientation: number;
  /** The raw EXIF block, untrusted: see exif.ts. */
  exif: Uint8Array | null;
};

/** A decoder's answer: what was asked for, or why there is none. */
export type DecodeReply =
  | { type: "thumbnail"; webp: Uint8Array }
  | { type: "header"; header: ImageHeader }
  /** libvips stopped at its own deadline. */
  | { type: "timeout"; message: string }
  | { type: "failed"; message: string };

const requestTypes = { path: 1, bytes: 2, header: 3 } as const;
const replyTypes = { thumbnail: 1, timeout: 2, failed: 3, header: 4 } as const;
const inputTypes = { path: 1, bytes: 2 } as const;

function frame(type: number, payload: Uint8Array) {
  const bytes = new Uint8Array(5 + payload.byteLength);
  new DataView(bytes.buffer).setUint32(0, payload.byteLength + 1, true);
  bytes[4] = type;
  bytes.set(payload, 5);
  return bytes;
}

const text = (value: string) => new TextEncoder().encode(value);

/** `numbers` as little-endian 32-bit unsigned integers, then `rest`. */
function fields(numbers: readonly number[], rest: Uint8Array) {
  const bytes = new Uint8Array(numbers.length * 4 + rest.byteLength);
  const view = new DataView(bytes.buffer);
  numbers.forEach((value, index) => view.setUint32(index * 4, value, true));
  bytes.set(rest, numbers.length * 4);
  return bytes;
}

/** The first `count` 32-bit fields of `payload` and what follows, or null when it is shorter. */
function split(payload: Uint8Array, count: number) {
  if (payload.byteLength < count * 4) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, count * 4);
  return {
    at: (index: number) => view.getUint32(index * 4, true),
    rest: payload.subarray(count * 4),
  };
}

const encodeInput = (input: ImageInput) =>
  input.type === "path"
    ? fields([inputTypes.path], text(input.path))
    : fields([inputTypes.bytes], input.bytes);

function parseInput(payload: Uint8Array): ImageInput | null {
  const read = split(payload, 1);
  if (read?.at(0) === inputTypes.path)
    return { type: "path", path: new TextDecoder().decode(read.rest) };
  if (read?.at(0) === inputTypes.bytes)
    return { type: "bytes", bytes: read.rest };
  return null;
}

/** The kind of answer `request` is given when it succeeds. */
const answerTo = (request: DecodeRequest) =>
  request.type === "header" ? "header" : "thumbnail";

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
    switch (request.type) {
      case "path":
        return frame(requestTypes.path, text(request.path));
      case "bytes":
        return frame(requestTypes.bytes, request.bytes);
      case "header":
        return frame(requestTypes.header, encodeInput(request.input));
    }
  },
  reply(reply: DecodeReply) {
    switch (reply.type) {
      case "thumbnail":
        return frame(replyTypes.thumbnail, reply.webp);
      case "header": {
        const { width, height, orientation, exif } = reply.header;
        return frame(
          replyTypes.header,
          fields([width, height, orientation], exif ?? new Uint8Array()),
        );
      }
      case "timeout":
      case "failed":
        return frame(replyTypes[reply.type], text(reply.message));
    }
  },
  parseRequest(type: number, payload: Uint8Array): DecodeRequest | null {
    if (type === requestTypes.path)
      return { type: "path", path: new TextDecoder().decode(payload) };
    if (type === requestTypes.bytes) return { type: "bytes", bytes: payload };
    if (type === requestTypes.header) {
      const input = parseInput(payload);
      return input && { type: "header", input };
    }
    return null;
  },
  /** The reply, or null when it is malformed: the decoder is broken or hostile. */
  parseReply(type: number, payload: Uint8Array): DecodeReply | null {
    if (type === replyTypes.thumbnail)
      return { type: "thumbnail", webp: payload };
    if (type === replyTypes.header) {
      const read = split(payload, 3);
      if (!read) return null;
      const [width, height, orientation] = [read.at(0), read.at(1), read.at(2)];
      if (width < 1 || height < 1 || orientation < 1 || orientation > 8)
        return null;
      return {
        type: "header",
        header: {
          width,
          height,
          orientation,
          exif: read.rest.byteLength > 0 ? read.rest : null,
        },
      };
    }
    const message = new TextDecoder().decode(payload);
    if (type === replyTypes.timeout) return { type: "timeout", message };
    if (type === replyTypes.failed) return { type: "failed", message };
    return null;
  },
  /** Whether `reply` answers `request`: what it asked for, or why there is none. */
  answers(request: DecodeRequest, reply: DecodeReply) {
    return (
      reply.type === "timeout" ||
      reply.type === "failed" ||
      reply.type === answerTo(request)
    );
  },
} as const;
