/**
 * Decodes untrusted images with sharp (thumbnails, posters, video frames, headers), as a
 * long-lived child process the server's decoder pools (thumbnail-decoders.ts) start under prlimit:
 * `bun thumbnail-decode.child.ts <thumbnail size> <max input pixels>`. It answers one request
 * frame on stdin with one reply frame on stdout (thumbnail-frames.ts), in order, and exits when
 * stdin closes. A hostile image can only crash, stall or exhaust this process, which the pool
 * then kills and replaces.
 */
import sharp from "sharp";
import {
  ThumbnailFrames,
  type DecodeReply,
  type DecodeRequest,
  type ImageInput,
} from "./thumbnail-frames";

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

/** Requests are at most a raw video frame of the largest poster, about 30 MB. */
const maxRequestBytes = 32 * 1024 * 1024;

const options = { limitInputPixels: maxInputPixels, failOn: "error" } as const;

const source = (input: ImageInput) =>
  input.type === "path" ? input.path : input.bytes;

async function answer(request: DecodeRequest): Promise<DecodeReply> {
  if (request.type === "header") {
    // No pixels are decoded, so an image of any size may say what it is.
    const { width, height, orientation, exif } = await sharp(
      source(request.input),
      { ...options, limitInputPixels: false },
    ).metadata();
    return {
      type: "header",
      header: {
        width,
        height,
        // Values past the eight EXIF defines turn nothing, as rotate() reads them.
        orientation:
          orientation !== undefined && orientation >= 1 && orientation <= 8
            ? orientation
            : 1,
        exif: exif ?? null,
      },
    };
  }
  if (request.type === "poster") {
    const image = sharp(source(request.input), options);
    const { width, height, orientation } = await image.metadata();
    // EXIF orientations 5 to 8 turn the image a quarter.
    const turned = (orientation ?? 1) >= 5;
    const { data, info } = await image
      .rotate()
      .resize({ ...request.box, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: request.quality })
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
    return {
      type: "picture",
      bytes: data,
      size: { width: info.width, height: info.height },
      source: turned ? { width: height, height: width } : { width, height },
    };
  }
  if (request.type === "frame") {
    const { pixels, size: frame, box, encoding } = request;
    const opaque = sharp(pixels, {
      ...options,
      raw: { width: frame.width + 1, height: frame.height, channels: 4 },
    })
      .extract({ left: 0, top: 0, ...frame })
      .removeAlpha()
      .resize({ ...box, fit: "inside", withoutEnlargement: true });
    const { data, info } = await (
      encoding.format === "webp"
        ? opaque.webp({ quality: encoding.quality })
        : opaque.jpeg({ quality: encoding.quality })
    )
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
    return {
      type: "picture",
      bytes: data,
      size: { width: info.width, height: info.height },
      source: frame,
    };
  }
  const webp = await sharp(source(request), options)
    .rotate()
    .resize(size, size, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 75 })
    .timeout({ seconds: 10 })
    .toBuffer();
  return { type: "thumbnail", webp };
}

async function draw(request: DecodeRequest): Promise<DecodeReply> {
  try {
    return await answer(request);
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
    void out.write(ThumbnailFrames.reply(await draw(request)));
    await out.flush();
  }
}
