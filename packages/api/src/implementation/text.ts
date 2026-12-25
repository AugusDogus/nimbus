import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type { Access } from "../access";
import type { OpenedDriveFile } from "../drive-file";
import {
  type DriveFailure,
  DriveRefusal,
  type FileEntry,
  type TextRead,
} from "../contracts/drive";
import { authorize } from "./access";
import { check, io, locate, resolve } from "./drive";

export const fileTag = (entry: Pick<FileEntry, "mtime" | "size">) =>
  `"${entry.mtime}-${entry.size}"`;

const invalidUtf8 = Schema.is(Schema.instanceOf(TypeError));

const isContinuationByte = (byte: number) =>
  (byte & 0b1100_0000) === 0b1000_0000;

function completeUtf8Length(bytes: Uint8Array) {
  let start = bytes.length;
  // external: A UTF-8 sequence is at most four bytes, so its lead byte is within the last four.
  for (let back = 1; back <= Math.min(4, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if (byte === undefined || !isContinuationByte(byte)) {
      start = bytes.length - back;
      break;
    }
  }
  const lead = bytes[start];
  if (lead === undefined) return bytes.length;
  const length =
    lead < 0x80
      ? 1
      : lead >= 0xf0
        ? 4
        : lead >= 0xe0
          ? 3
          : lead >= 0xc0
            ? 2
            : 1;
  return start + length <= bytes.length ? bytes.length : start;
}

export const read = Effect.fn("Drive.readText")(function* (
  open: (absolute: string) => Promise<OpenedDriveFile>,
  access: Pick<Access, "can">,
  requested: string,
  range: { offset: number; maxBytes: number },
) {
  const located = yield* locate(requested);
  yield* authorize(access, located.relative, "read");
  const target = yield* resolve(located.relative);
  return yield* Effect.acquireUseRelease(
    io("open drive file", () => open(target.absolute)),
    (opened) => readRange(opened, target.relative, range),
    ({ handle }) => io("close drive file", () => handle.close()),
  );
});

const readRange = Effect.fn("Drive.readRange")(function* (
  { handle, stats }: OpenedDriveFile,
  path: string,
  range: { offset: number; maxBytes: number },
): Effect.fn.Return<TextRead, DriveRefusal | DriveFailure> {
  if (!stats.isFile())
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose a file to read. Folders have no text content.",
    });
  const size = stats.size;
  const etag = fileTag({ mtime: stats.mtimeMs, size });
  const offset = Math.min(range.offset, size);
  const buffer = new Uint8Array(Math.min(range.maxBytes, size - offset));
  const { bytesRead } = yield* io("read text range", () =>
    handle.read(buffer, 0, buffer.length, offset),
  );
  const bytes = buffer.subarray(0, bytesRead);
  const binary = { kind: "binary", path, size, etag } as const;
  if (bytes.includes(0)) return binary;
  const first = bytes[0];
  if (first !== undefined && isContinuationByte(first))
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message:
        "This offset falls inside a multi-byte character. Start at 0 or at a nextOffset returned by a previous read.",
    });
  const complete =
    offset + bytesRead >= size ? bytes.length : completeUtf8Length(bytes);
  const content = yield* check("decode UTF-8", () =>
    new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, complete),
    ),
  ).pipe(
    Effect.catchIf(
      ({ cause }) => invalidUtf8(cause),
      () => Effect.succeed(null),
    ),
  );
  if (content === null) return binary;
  const end = offset + complete;
  return {
    kind: "text",
    path,
    size,
    etag,
    offset,
    content,
    nextOffset: end >= size ? null : end,
  };
});
