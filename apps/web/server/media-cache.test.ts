import { expect, test, spyOn } from "bun:test";
import { mkdir, stat, symlink, utimes, unlink } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { ContentIndexOutbound } from "./content-index-protocol";
import { openTestDrive } from "./drive-testing";
import { FileDetails } from "./file-details";
import { FileVersion } from "./file-version";
import { MediaCache } from "./media-cache";
import { MediaProbe } from "./media-probe";

const audio = (sampleRate: number) => {
  const data = Buffer.alloc(44 + 32000, 128);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
};

const supported = Bun.which("prlimit") && Bun.which("ffmpeg");

test.skipIf(!supported)(
  "reopening the private media database skips FFmpeg and a same-size replacement invalidates the result",
  async () => {
    const drive = await openTestDrive();
    const directory = drive.absolute(".nimbus");
    const file = drive.absolute("a.wav");
    const probe = spyOn(MediaProbe, "probe");
    try {
      await mkdir(directory, { recursive: true });
      await Bun.write(file, audio(8000));
      await utimes(file, 100, 100);
      const first = MediaCache.open(directory);
      try {
        expect(await FileDetails.media("a.wav", file, first)).toMatchObject({
          kind: "audio",
          duration: 4,
        });
      } finally {
        first.close();
      }
      expect(
        (await stat(path.join(directory, "media-details-v1.db"))).mode & 0o777,
      ).toBe(0o600);
      FileDetails.forgetForTest();
      const second = MediaCache.open(directory);
      try {
        expect(await FileDetails.media("a.wav", file, second)).toMatchObject({
          duration: 4,
        });
        expect(probe).toHaveBeenCalledTimes(1);
        await Bun.write(file, audio(16000));
        await utimes(file, 100, 100);
        expect(await FileDetails.media("a.wav", file, second)).toMatchObject({
          duration: 2,
        });
        expect(probe).toHaveBeenCalledTimes(2);
      } finally {
        second.close();
      }
    } finally {
      probe.mockRestore();
      FileDetails.forgetForTest();
      await drive.close();
    }
  },
);

test.skipIf(!supported)(
  "the worker backfills before preview, keeps GPS private, indexes live changes and drops missing files",
  async () => {
    const drive = await openTestDrive();
    const directory = drive.absolute(".nimbus");
    await mkdir(directory, { recursive: true });
    const store = MediaCache.open(directory);
    const worker = new Worker(
      new URL("./content-index.worker.ts", import.meta.url),
      { type: "module" },
    );
    const stopped = Promise.withResolvers<void>();
    const crawled = Promise.withResolvers<void>();
    worker.onmessage = ({ data }: MessageEvent<ContentIndexOutbound>) => {
      if (data.type === "stopped") stopped.resolve();
      if (data.type === "crawled") crawled.resolve();
      if (data.type === "failed") crawled.reject(new Error(data.message));
    };
    async function prepared(name: string) {
      const version = FileVersion.of(await stat(drive.absolute(name)));
      for (let i = 0; i < 250; i++) {
        const result = store.get(name, version);
        if (result) return result;
        await Bun.sleep(40);
      }
      throw new Error(`No metadata prepared for ${name}`);
    }
    try {
      const song = drive.absolute("song.wav");
      await Bun.write(song, audio(8000));
      // The release before chapters cached audio with the bare filesystem version.
      store.db.run("INSERT INTO media (path,version,facts) VALUES (?,?,?)", [
        "song.wav",
        FileVersion.of(await stat(song)),
        '{"kind":"audio","duration":4}',
      ]);
      await symlink(song, drive.absolute("link.wav"));
      await Bun.write(path.join(directory, "private.wav"), audio(8000));
      await sharp({
        create: { width: 30, height: 20, channels: 3, background: "red" },
      })
        .withExif({
          IFD3: {
            GPSLatitudeRef: "N",
            GPSLatitude: "10/1 0/1 0/1",
            GPSLongitudeRef: "W",
            GPSLongitude: "20/1 30/1 0/1",
          },
        })
        .jpeg()
        .toFile(drive.absolute("pic.jpg"));
      worker.postMessage({
        type: "start",
        root: drive.root,
        database: path.join(directory, "content-index.db"),
        vectors: path.join(directory, "vectors.db"),
      });
      await crawled.promise;
      expect(await prepared("song.wav")).toMatchObject({
        kind: "audio",
        tags: { chapters: [] },
        duration: 4,
      });
      expect(await prepared("pic.jpg")).toMatchObject({
        kind: "image",
        hasPlace: true,
      });
      expect(
        JSON.stringify(store.db.query("SELECT facts FROM media").all()),
      ).not.toMatch(/latitude|longitude/i);
      expect(
        (await FileDetails.of("pic.jpg", drive.absolute("pic.jpg"))).place,
      ).toEqual({ latitude: 10, longitude: -20.5 });
      await Bun.write(song, audio(16000));
      worker.postMessage({ type: "changed", path: song });
      expect(await prepared("song.wav")).toMatchObject({ duration: 2 });
      await unlink(song);
      worker.postMessage({ type: "rescan" });
      for (
        let i = 0;
        i < 100 &&
        store.db.query("SELECT 1 FROM media WHERE path='song.wav'").get();
        i++
      )
        await Bun.sleep(20);
      expect(store.db.query("SELECT path FROM media").all()).toEqual([
        { path: "pic.jpg" },
      ]);
    } finally {
      worker.postMessage({ type: "stop" });
      await stopped.promise;
      worker.terminate();
      store.close();
      await drive.close();
    }
  },
  30_000,
);

test("a book's row from before books had formats or protection is stale, so the crawl reads the book again", async () => {
  const drive = await openTestDrive();
  try {
    const directory = drive.absolute(".nimbus");
    await mkdir(directory, { recursive: true });
    await drive.write("Novel.epub", "a book");
    const version = FileVersion.of(await stat(drive.absolute("Novel.epub")));
    const cache = MediaCache.open(directory);
    try {
      cache.db
        .query("INSERT INTO media (path, version, facts) VALUES (?, ?, ?)")
        .run(
          "Novel.epub",
          version,
          JSON.stringify({
            kind: "epub",
            title: "Old",
            author: null,
            cover: false,
          }),
        );
      expect(cache.has("Novel.epub", version)).toBe(false);
      const details = {
        kind: "book",
        title: "New",
        author: null,
        cover: false,
        protection: "none",
      } as const;
      cache.put("Novel.epub", version, details);
      expect(cache.has("Novel.epub", version)).toBe(true);
      expect(cache.get("Novel.epub", version)).toEqual(details);
    } finally {
      cache.close();
    }
  } finally {
    await drive.close();
  }
});
