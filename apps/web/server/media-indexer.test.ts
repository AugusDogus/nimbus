import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, stat, utimes } from "node:fs/promises";
import * as Effect from "effect/Effect";
import sharp from "sharp";
import { openTestDrive, type TestDrive } from "./drive-testing";
import { FileDetailsEffects } from "./file-details";
import { FileVersion } from "./file-version";
import { MediaCache } from "./media-cache";
import { MediaIndexer } from "./media-indexer";
import { previewPromise } from "./preview-runtime";

let drive: TestDrive;
beforeEach(async () => {
  drive = await openTestDrive();
  await mkdir(drive.absolute(".nimbus"), { recursive: true });
});
afterEach(async () => {
  await drive.close();
});

const photo = (width: number) =>
  sharp({ create: { width, height: 20, channels: 3, background: "red" } })
    .jpeg()
    .toBuffer();

/** Runs `use` with an indexer of the drive, closed after. */
const withIndexer = previewPromise(
  (use: (index: MediaIndexer) => Promise<void>) =>
    MediaIndexer.make(drive.root, drive.absolute(".nimbus")).pipe(
      Effect.flatMap((index) => Effect.promise(() => use(index))),
      Effect.scoped,
      Effect.orDie,
    ),
);

/** Scans `names` as a crawl does and waits until a file scanned after them was prepared. */
async function crawl(index: MediaIndexer, names: string[]) {
  const store = MediaCache.open(drive.absolute(".nimbus"));
  try {
    const last = `last-${crypto.randomUUID()}.jpg`;
    await Bun.write(drive.absolute(last), await photo(30));
    for (const name of [...names, last])
      index.discover(name, await stat(drive.absolute(name)), false);
    const version = FileVersion.of(await stat(drive.absolute(last)));
    while (!store.has(last, version)) await Bun.sleep(20);
  } finally {
    store.close();
  }
}

test.skipIf(!Bun.which("prlimit"))(
  "a damaged photo is read once per version, and one that could not be tried is read again",
  async () => {
    const attempt = FileDetailsEffects.attempt;
    const reading = spyOn(FileDetailsEffects, "attempt");
    const reads = (name: string) =>
      reading.mock.calls.filter(([read]) => read === name).length;
    // The reader answers this without having been able to try, as past its deadline.
    reading.mockImplementation((name, file, signal) =>
      name === "late.jpg"
        ? Effect.succeed({ details: { kind: "none" }, place: null })
        : attempt(name, file, signal),
    );
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await Bun.write(drive.absolute("damaged.jpg"), "not a photo");
      await Bun.write(drive.absolute("late.jpg"), await photo(30));
      const names = ["damaged.jpg", "late.jpg"];
      await withIndexer(async (index) => {
        await crawl(index, names);
        await crawl(index, names);
        expect(names.map(reads)).toEqual([1, 2]);

        await Bun.write(drive.absolute("damaged.jpg"), "still no photo");
        await utimes(drive.absolute("damaged.jpg"), 100, 100);
        await crawl(index, names);
        expect(names.map(reads)).toEqual([2, 3]);
      });
    } finally {
      warning.mockRestore();
      reading.mockRestore();
    }
  },
  30_000,
);
