import * as Schema from "effect/Schema";

const number = Schema.NullOr(Schema.Finite);
const text = Schema.NullOr(Schema.String);

export const AudioTags = Schema.Struct({
  title: text,
  artist: text,
  album: text,
  audiobook: Schema.Boolean,
  cover: Schema.Boolean,
  chapters: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      start: Schema.Finite,
      end: Schema.Finite,
    }),
  ),
});
export type AudioTags = typeof AudioTags.Type;

/** Only facts shown in the panel. Coordinates are read separately, on request. */
export const MediaDetails = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("audio"),
    tags: AudioTags,
    duration: number,
    bitrate: number,
    codec: text,
    channels: text,
    sampleRate: number,
  }),
  Schema.Struct({
    kind: Schema.Literal("video"),
    duration: number,
    width: number,
    height: number,
    frameRate: number,
    videoCodec: text,
    audioCodec: text,
    bitrate: number,
    rotation: number,
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    width: Schema.Finite,
    height: Schema.Finite,
    taken: Schema.NullOr(Schema.Struct({ local: Schema.String, offset: text })),
    camera: text,
    lens: text,
    exposure: Schema.Struct({
      seconds: number,
      fNumber: number,
      iso: number,
      focalLength: number,
    }),
    hasPlace: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("pdf"),
    pages: Schema.Finite,
    pageSize: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
    title: text,
  }),
  Schema.Struct({
    kind: Schema.Literal("book"),
    title: text,
    author: text,
    /** Whether the book names a cover picture, which its thumbnail shows. */
    cover: Schema.Boolean,
    /**
     * Whether the book's text is encrypted (a Kindle book's DRM), so the reader never opens it,
     * or `unknown` when its damaged headers cannot say, so no reader starts for it unasked.
     */
    protection: Schema.Literals(["none", "protected", "unknown"]),
  }),
  Schema.Struct({ kind: Schema.Literal("none") }),
]);
export type MediaDetails = typeof MediaDetails.Type;

export class MediaCacheFailure extends Schema.TaggedError<MediaCacheFailure>()(
  "MediaCacheFailure",
  {
    cause: Schema.Defect(),
  },
) {}
