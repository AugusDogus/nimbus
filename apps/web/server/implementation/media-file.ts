import * as Effect from "effect/Effect";
import { DriveFile, type OpenedDriveFile } from "@nimbus/api/drive-file";
import { io } from "@nimbus/api/drive-runtime";
import { FileVersion } from "../file-version";

export const withFile = Effect.fn("MediaFile.withFile")(function* <A, E, R>(
  absolute: string,
  use: (file: OpenedDriveFile) => Effect.Effect<A, E, R>,
  root?: string,
) {
  return yield* Effect.acquireUseRelease(
    io("open media file", () => DriveFile.openFile(absolute, root)),
    use,
    (file) => io("close media file", () => file.handle.close()),
  );
});

export const unchanged = Effect.fn("MediaFile.unchanged")(function* (
  file: OpenedDriveFile,
) {
  const stats = yield* io("verify media file version", () =>
    file.handle.stat(),
  );
  return FileVersion.of(stats) === FileVersion.of(file.stats);
});
