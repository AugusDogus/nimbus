/**
 * Draws thumbnails of untrusted images with sharp, as a long-lived child process the server's
 * decoder pool (thumbnail-decoders.ts) starts under prlimit:
 * `bun thumbnail-decode.child.ts <thumbnail size> <max input pixels>`. It answers one request
 * frame on stdin with one reply frame on stdout (thumbnail-frames.ts), in order, and exits when
 * stdin closes. A hostile image can only crash, stall or exhaust this process, which the pool
 * then kills and replaces.
 */
import sharp from "sharp";
import { ThumbnailFrames, type DecodeReply } from "./thumbnail-frames";

const size = Number(process.argv[2]);
const maxInputPixels = Number(process.argv[3]);
if (!Number.isSafeInteger(size) || !Number.isSafeInteger(maxInputPixels)) {
  console.error(
    "Usage: thumbnail-decode.child.ts <thumbnail size> <max input pixels>",
  );
  process.exit(2);
}

// Paths are /proc descriptor names, reused for other files: no answer may come from a cache.
sharp.cache(false);
// The pool runs one process per job at once; each uses one libvips thread.
sharp.concurrency(1);

/** Requests are at most a picture read out of a document, 4 MB, or a path. */
const maxRequestBytes = 8 * 1024 * 1024;

async function draw(input: string | Uint8Array): Promise<DecodeReply> {
  try {
    const webp = await sharp(input, {
      limitInputPixels: maxInputPixels,
      failOn: "error",
    })
      .rotate()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 75 })
      .timeout({ seconds: 10 })
      .toBuffer();
    return { type: "thumbnail", webp };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // libvips reports its deadline as "timeout: N% complete".
    return /\btimeout: \d+% complete/.test(message)
      ? { type: "timeout", message }
      : { type: "failed", message };
  }
}

const frames = ThumbnailFrames.reader(maxRequestBytes);
const out = Bun.stdout.writer();
for await (const chunk of Bun.stdin.stream()) {
  const complete = frames.push(chunk);
  if (complete === null) process.exit(3);
  for (const { type, payload } of complete) {
    const request = ThumbnailFrames.parseRequest(type, payload);
    if (request === null) process.exit(3);
    void out.write(
      ThumbnailFrames.reply(
        await draw(request.type === "path" ? request.path : request.bytes),
      ),
    );
    await out.flush();
  }
}
