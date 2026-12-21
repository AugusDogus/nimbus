import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  DriveRefusal,
  type DriveFailure,
  readableFile,
} from "@nimbus/api/drive-runtime";
import type { Access } from "@nimbus/api/access";
import type { reading } from "../db/schema";
import { FileKind } from "../../lib/file-kind";
import type { ReadingUpdate } from "../contracts/reading";

export const book = Effect.fn("Reading.book")(function* (
  target: {
    readonly relative: string;
    readonly stats: { readonly size: number; readonly mtimeMs: number };
  },
  userId: string,
) {
  if (FileKind.of(target.relative).type !== "epub")
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose an EPUB book to save a reading position.",
    });
  return {
    path: target.relative,
    userId,
    version: `${target.stats.size}:${target.stats.mtimeMs}`,
  };
});

type Row = typeof reading.$inferSelect;

export type Book = Effect.Success<ReturnType<typeof book>>;
export class Reading extends Context.Service<
  Reading,
  {
    readonly read: (item: Book) => Effect.Effect<Row | undefined, DriveFailure>;
    readonly write: (
      item: Book,
      update: ReadingUpdate,
    ) => Effect.Effect<number | null, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/reading") {}

const locate = Effect.fn("Reading.locate")(function* (
  access: Access,
  path: string,
) {
  const target = yield* readableFile(access, path);
  return yield* book(target, access.user.id);
});

export const progress = Effect.fn("Reading.progress")(function* (item: Book) {
  const store = yield* Reading;
  const row = yield* store.read(item);
  if (!row || row.version !== item.version)
    return {
      version: item.version,
      revision: row?.revision ?? 0,
      location: null,
      fraction: 0,
      chapter: null,
    };
  return {
    version: item.version,
    revision: row.revision,
    location: row.location,
    fraction: row.fraction,
    chapter: row.chapter,
  };
});

export const update = Effect.fn("Reading.update")(function* (
  item: Book,
  input: ReadingUpdate,
) {
  if (input.version !== item.version) return null;
  const store = yield* Reading;
  return yield* store.write(item, input);
});

export const load = Effect.fn("Reading.load")(function* (
  access: Access,
  path: string,
) {
  return yield* progress(yield* locate(access, path));
});

export const save = Effect.fn("Reading.save")(function* (
  access: Access,
  input: ReadingUpdate,
) {
  return yield* update(yield* locate(access, input.path), input);
});
