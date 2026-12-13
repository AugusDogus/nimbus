import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  DriveRefusal,
  DriveFailure,
  readableFile,
} from "@nimbus/api/drive-runtime";
import type { Access } from "@nimbus/api/access";
import type { listening } from "../db/schema";
import { FileKind } from "../../lib/file-kind";
import { bookmarks, type ListeningUpdate } from "../contracts/listening";

export const book = Effect.fn("Listening.book")(function* (
  target: {
    readonly relative: string;
    readonly stats: { readonly size: number; readonly mtimeMs: number };
  },
  userId: string,
) {
  if (FileKind.of(target.relative).type !== "audio")
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message: "Choose an audio file to save a listening position.",
    });
  return {
    path: target.relative,
    userId,
    version: `${target.stats.size}:${target.stats.mtimeMs}`,
  };
});

type Row = typeof listening.$inferSelect;

export type Book = Effect.Success<ReturnType<typeof book>>;
export class Listening extends Context.Service<
  Listening,
  {
    readonly read: (item: Book) => Effect.Effect<Row | undefined, DriveFailure>;
    readonly write: (
      item: Book,
      update: ListeningUpdate,
    ) => Effect.Effect<number | null, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/listening") {}

const locate = Effect.fn("Listening.locate")(function* (
  access: Access,
  path: string,
) {
  const target = yield* readableFile(access, path);
  return yield* book(target, access.user.id);
});

const decodeBookmarks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(bookmarks),
);

export const progress = Effect.fn("Listening.progress")(function* (item: Book) {
  const store = yield* Listening;
  const row = yield* store.read(item);
  if (!row || row.version !== item.version)
    return {
      version: item.version,
      revision: row?.revision ?? 0,
      positionMs: 0,
      speed: 100,
      bookmarks: [],
    };
  return {
    version: item.version,
    revision: row.revision,
    positionMs: row.positionMs,
    speed: row.speed,
    bookmarks: yield* decodeBookmarks(row.bookmarks).pipe(
      Effect.mapError(
        (cause) =>
          new DriveFailure({ operation: "decode listening bookmarks", cause }),
      ),
    ),
  };
});

export const update = Effect.fn("Listening.update")(function* (
  item: Book,
  input: ListeningUpdate,
) {
  if (input.version !== item.version) return null;
  const store = yield* Listening;
  return yield* store.write(item, input);
});

export const load = Effect.fn("Listening.load")(function* (
  access: Access,
  path: string,
) {
  return yield* progress(yield* locate(access, path));
});

export const save = Effect.fn("Listening.save")(function* (
  access: Access,
  input: ListeningUpdate,
) {
  return yield* update(yield* locate(access, input.path), input);
});
