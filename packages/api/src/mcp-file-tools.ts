import {
  Drive,
  resolve,
  entry as entryAt,
  authorize,
  io,
  DriveFailure,
  DriveRefusal,
} from "./drive-runtime";
import * as Effect from "effect/Effect";
import { TRPCError } from "@trpc/server";

import { z } from "zod";
import { permissionFor } from "./access";

import {
  commitStagedFileEffect,
  fileTag,
  readFileTextEffect,
  stageFileEffect,
} from "./file-content";

import { fileNameSchema } from "./file-name";
import { McpScope } from "./mcp-scope";
import {
  additive,
  defineEffectTool,
  destructive,
  entryOutput,
  idempotentChange,
  isoTime,
  pageInput,
  pageOutput,
  paginate,
  pathInput,
  readOnly,
  toEntry,
} from "./mcp-tool";
import { FileListing } from "./file-listing";

import { UploadDestination } from "./upload-destination";

export const MAX_TEXT_READ_BYTES = 256 * 1024;
export const MAX_TEXT_WRITE_BYTES = 4 * 1024 * 1024;

const byFolderThenName = (
  a: { type: string; name: string },
  b: { type: string; name: string },
) =>
  a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1;

const listFolder = defineEffectTool({
  name: "list_folder",
  title: "List folder",
  description:
    'List the files and folders inside a folder, folders first. Use "" for the drive root. Returns pages; pass nextCursor to continue.',
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({ path: pathInput.default(""), ...pageInput(100, 500) }),
  output: z.object({
    path: z.string(),
    entries: z.array(entryOutput),
    ...pageOutput,
  }),
  *run({ caller }, input) {
    const target = yield* resolve(input.path);
    const entries = FileListing.entries(
      yield* io("files.list", () =>
        caller.files.list({ path: target.relative, includeStats: false }),
      ),
    );
    const page = paginate([...entries].sort(byFolderThenName), input);
    // Only this page is statted: a large folder takes many calls to read.
    const drive = yield* Drive;
    const stats = yield* drive.statChildren(
      target.absolute,
      page.items.map(({ name }) => name),
    );
    return {
      path: target.relative,
      entries: page.items.flatMap((item, index) => {
        const found = stats[index];
        // It was removed or replaced by something else since the folder was listed.
        if (!found || (!found.isDirectory() && !found.isFile())) return [];
        return [
          toEntry({
            ...item,
            type: found.isDirectory() ? "dir" : "file",
            mtime: found.mtimeMs,
            size: found.size,
          }),
        ];
      }),
      nextCursor: page.nextCursor,
    };
  },
});

const stat = defineEffectTool({
  name: "get_item",
  title: "Get item details",
  description:
    "Get one file or folder's size, modification time, version tag (etag), and what you may do with it.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({ path: pathInput }),
  output: entryOutput.extend({
    etag: z
      .string()
      .nullable()
      .describe("Version tag of a file; pass to write_text as expectedEtag"),
    canWrite: z.boolean(),
    canShare: z.boolean(),
  }),
  *run({ access, caller }, input) {
    const target = yield* resolve(input.path);
    const current = yield* access();
    if (!current.canBrowse(target.relative))
      return yield* new DriveRefusal({
        code: "FORBIDDEN",
        message:
          "You do not have access to this item. Ask its owner to share it with you.",
      });
    const entry = yield* entryAt(target.relative);
    const capabilities = yield* io("access.capabilities", () =>
      caller.access.capabilities({
        path: target.relative,
      }),
    );
    return {
      ...toEntry({ ...entry, permission: permissionFor(current, entry.path) }),
      etag: entry.type === "file" ? fileTag(entry) : null,
      canWrite: capabilities.canWrite,
      canShare: capabilities.canShare,
    };
  },
});

const search = defineEffectTool({
  name: "search_files",
  title: "Search files",
  description:
    "Find files and folders by name under a folder you can read, using Nimbus's filename index (case-insensitive). Names containing the whole query come first; then items whose name holds some of its words and whose folders hold the rest, so `2024 invoice` finds Finance/2024/invoice-0042.pdf. With searchIn `text`, find files by their text (documents, PDFs, spreadsheets, text and code) instead: files with the query's words and, where the server has search by meaning, files whose text means what the query says, best first, each with a snippet of the passage that matched; the last word also matches longer words it begins. Without search by meaning, files must have every word. total counts every match; page through all of them with nextCursor. complete is false while an index is still being built, so some matches may be missing.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({
    query: z.string().trim().min(1).max(200),
    path: pathInput
      .default("")
      .describe("Folder to search under. Defaults to the whole drive."),
    searchIn: z
      .enum(["names", "text"])
      .default("names")
      .describe(
        "`names` (the default) searches file and folder names; `text` searches inside files.",
      ),
    ...pageInput(50, 200),
    cursor: z
      .string()
      .regex(
        /^[\w-]{1,200}$/,
        "Pass a cursor exactly as a previous call returned it.",
      )
      .optional()
      .describe(
        "Opaque cursor from a previous call's nextCursor. Omit for the first page.",
      ),
  }),
  output: z.object({
    entries: z.array(
      entryOutput.extend({
        snippet: z
          .object({
            text: z.string(),
            ranges: z
              .array(z.tuple([z.number(), z.number()]))
              .describe("[start, end) offsets of the matching words in text"),
          })
          .optional()
          .describe(
            "For searchIn `text`: the part of the file's text that matched",
          ),
      }),
    ),
    total: z.number(),
    restarted: z
      .boolean()
      .describe(
        "True when the previous page could not be continued (the drive changed a lot, your recent opens changed, or the cursor is from before a restart): this is the first page again, so replace the entries you have with it and page on from its nextCursor. No match is skipped either way.",
      ),
    truncated: z.boolean(),
    complete: z.boolean(),
    ...pageOutput,
  }),
  *run({ caller }, input) {
    if (input.searchIn === "text") {
      // Text pages are numbered from the first match; the cursor is where the next one starts.
      const offset = input.cursor === undefined ? 0 : Number(input.cursor);
      if (!Number.isSafeInteger(offset) || offset > 10_000)
        return yield* new DriveRefusal({
          code: "BAD_REQUEST",
          message:
            "That cursor is not one search_files returned for searchIn `text`. Search again without a cursor.",
        });
      const found = yield* io("catalog.searchText", () =>
        caller.catalog.searchText({
          query: input.query,
          path: input.path,
          limit: Math.min(input.limit, 100),
          offset,
        }),
      );
      const next = offset + Math.min(input.limit, 100);
      return {
        entries: found.entries.map((entry) => ({
          ...toEntry(entry),
          snippet: entry.snippet,
        })),
        total: found.total,
        restarted: false,
        truncated: found.more,
        complete: found.complete,
        nextCursor: found.more && next <= 10_000 ? String(next) : null,
      };
    }
    const result = yield* io("catalog.search", () =>
      caller.catalog.search({
        query: input.query,
        path: input.path,
        limit: input.limit,
        depth: "full",
        cursor: input.cursor,
      }),
    );
    return {
      entries: result.entries.map(toEntry),
      total: result.total,
      restarted: result.restarted,
      truncated: result.truncated,
      complete: result.complete,
      nextCursor: result.next,
    };
  },
});

const readText = defineEffectTool({
  name: "read_text",
  title: "Read text file",
  description: `Read a UTF-8 text file in byte ranges of at most ${MAX_TEXT_READ_BYTES / 1024} KiB. Continue from nextOffset until it is null. Binary files are reported, not decoded; use get_download_link for them.`,
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({
    path: pathInput,
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Byte offset: 0, or a nextOffset from a previous read"),
    maxBytes: z
      .number()
      .int()
      // The longest UTF-8 character, so every read advances.
      .min(4)
      .max(MAX_TEXT_READ_BYTES)
      .default(64 * 1024),
  }),
  output: z.object({
    path: z.string(),
    size: z.number().describe("Total file size in bytes"),
    etag: z.string(),
    content: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("text"),
        text: z.string(),
        offset: z.number(),
        nextOffset: z.number().nullable(),
      }),
      z.object({ kind: z.literal("binary"), hint: z.string() }),
    ]),
  }),
  *run({ access }, input) {
    const read = yield* readFileTextEffect(yield* access(), input.path, {
      offset: input.offset,
      maxBytes: input.maxBytes,
    });
    return {
      path: read.path,
      size: read.size,
      etag: read.etag,
      content:
        read.kind === "text"
          ? {
              kind: "text" as const,
              text: read.content,
              offset: read.offset,
              nextOffset: read.nextOffset,
            }
          : {
              kind: "binary" as const,
              hint: "This file is not UTF-8 text. Use get_download_link to fetch its bytes.",
            },
    };
  },
});

const downloadLink = defineEffectTool({
  name: "get_download_link",
  title: "Get download link",
  description:
    "Create a short-lived URL that downloads a file, or a folder as a ZIP archive, with your access. It stops working after expiresAt, if this connection is revoked, or if your access changes.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({ path: pathInput }),
  output: z.object({
    url: z.string(),
    expiresAt: z.string(),
    type: z.enum(["file", "folder"]),
  }),
  *run({ access, context }, input) {
    const target = yield* resolve(input.path);
    yield* authorize(yield* access(), target.relative, "read");
    const entry = yield* entryAt(target.relative);
    const link = yield* io("downloadLink", () =>
      context.downloadLink(target.relative),
    );
    return {
      url: link.url,
      expiresAt: isoTime(link.expiresAt),
      type: entry.type === "dir" ? ("folder" as const) : ("file" as const),
    };
  },
});

const entryOrNull = (relative: string) =>
  entryAt(relative).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );

const uploadLink = defineEffectTool({
  name: "get_upload_link",
  title: "Get upload link",
  description:
    'Create a short-lived URL to upload a file of any size or type by HTTP PUT of its raw bytes, such as with curl -T; never put file bytes in tool arguments. With folder: true, PUT each file to url/<relative path> beneath that folder; missing subfolders are created. Like write_text, it refuses to replace a file unless you pass expectedEtag or onConflict "overwrite"; "keep-both" numbers the new name instead. Start each upload before expiresAt; one in progress may finish. Each path uploads once per link.',
  scope: McpScope.write,
  annotations: { ...additive, destructiveHint: true },
  input: z.object({
    path: pathInput.describe(
      "File path, including its name; with folder: true, an existing folder.",
    ),
    folder: z.boolean().default(false),
    onConflict: z.enum(["refuse", "overwrite", "keep-both"]).default("refuse"),
    expectedEtag: z
      .string()
      .max(100)
      .optional()
      .describe("Replace only this version of the file, from get_item"),
  }),
  output: z.object({
    url: z.string(),
    method: z.literal("PUT"),
    headers: z
      .record(z.string(), z.string())
      .describe("Headers to send; none are required"),
    expiresAt: z.string(),
    curl: z.string().describe("A ready-to-run example"),
  }),
  *run({ access, context }, input) {
    if (
      input.expectedEtag !== undefined &&
      (input.folder || input.onConflict !== "refuse")
    )
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message:
          "expectedEtag names one version of one file, so it cannot be combined with folder: true or onConflict. Nothing was created. Pass only one of them.",
      });
    const target = yield* resolve(input.path);
    yield* authorize(yield* access(), target.relative, "write");
    const current = yield* entryOrNull(target.relative);
    if (input.folder) {
      if (current?.type !== "dir")
        return yield* new DriveRefusal({
          code: "NOT_FOUND",
          message: `${target.relative || "The drive root"} is not a folder. No link was created. Create it with create_folder, or pass a file path without folder: true.`,
        });
      const link = yield* io("uploadLink", () =>
        context.uploadLink({
          kind: "folder",
          path: target.relative,
          rule: { kind: input.onConflict },
        }),
      );
      return {
        url: link.url,
        method: "PUT" as const,
        headers: {},
        expiresAt: isoTime(link.expiresAt),
        curl: `cd ./local-folder && find . -type f | while IFS= read -r f; do f="\${f#./}"; curl -g -sS --fail-with-body --variable "p=$f" --expand-url "${link.url}/{{p:url}}" -T "$f" || break; done`,
      };
    }
    const name = fileNameSchema.safeParse(
      target.relative.split("/").pop() ?? "",
    );
    if (!name.success)
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message:
          "Choose a file name without control characters. The name .nimbus is reserved. No link was created.",
      });
    if (current?.type === "dir")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message: `${target.relative} is a folder. No link was created. Choose a file path inside it, or pass folder: true.`,
      });
    const rule =
      input.expectedEtag !== undefined
        ? { kind: "match" as const, etag: input.expectedEtag }
        : { kind: input.onConflict };
    if (
      current !== null &&
      rule.kind !== "keep-both" &&
      !UploadDestination.accepts(rule, current)
    )
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message:
          rule.kind === "match"
            ? `${target.relative} changed since you read it (its etag is now ${fileTag(current)}). No link was created. Read it again, then retry with the new etag.`
            : `${target.relative} already exists. No link was created. Pass its etag as expectedEtag to replace it, onConflict "overwrite", or onConflict "keep-both".`,
      });
    if (current === null && rule.kind === "match")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message: `No file exists at ${target.relative}, so it does not match expectedEtag. No link was created. Omit expectedEtag to create it.`,
      });
    const parent = target.relative.slice(
      0,
      Math.max(0, target.relative.lastIndexOf("/")),
    );
    if ((yield* entryOrNull(parent))?.type !== "dir")
      return yield* new DriveRefusal({
        code: "NOT_FOUND",
        message:
          "The parent folder does not exist. No link was created. Create it with create_folder first.",
      });
    const link = yield* io("uploadLink", () =>
      context.uploadLink({
        kind: "file",
        path: target.relative,
        rule,
      }),
    );
    return {
      url: link.url,
      method: "PUT" as const,
      headers: {},
      expiresAt: isoTime(link.expiresAt),
      curl: `curl -sS --fail-with-body -T ./local-file "${link.url}"`,
    };
  },
});

const sharedWithMe = defineEffectTool({
  name: "list_shared_with_me",
  title: "List items shared with me",
  description:
    "List the files and folders other people have shared with your account, with your permission on each.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object(pageInput(100, 500)),
  output: z.object({ entries: z.array(entryOutput), ...pageOutput }),
  *run({ caller }, input) {
    const page = paginate(
      yield* io("catalog.shared", () => caller.catalog.shared()),
      input,
    );
    return { entries: page.items.map(toEntry), nextCursor: page.nextCursor };
  },
});

const trashOutput = z.object({
  id: z.string().describe("Pass to restore_from_trash"),
  path: z.string().describe("Original location"),
  deletedAt: z.string(),
  expiresAt: z
    .string()
    .describe("Nimbus permanently deletes the item after this time"),
});
const toTrash = (item: {
  id: string;
  path: string;
  deletedAt: number;
  expiresAt: number;
}) => ({
  id: item.id,
  path: item.path,
  deletedAt: isoTime(item.deletedAt),
  expiresAt: isoTime(item.expiresAt),
});

const listTrash = defineEffectTool({
  name: "list_trash",
  title: "List trash",
  description:
    "List items you moved to trash, newest first. Items stay for 30 days and can be restored with restore_from_trash.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object(pageInput(100, 500)),
  output: z.object({ items: z.array(trashOutput), ...pageOutput }),
  *run({ caller }, input) {
    const items = [
      ...(yield* io("trash.list", () => caller.trash.list())),
    ].sort((a, b) => b.deletedAt - a.deletedAt);
    const page = paginate(items, input);
    return { items: page.items.map(toTrash), nextCursor: page.nextCursor };
  },
});

const writeText = defineEffectTool({
  name: "write_text",
  title: "Write text file",
  description: `Create a UTF-8 text file, or replace one, with up to ${MAX_TEXT_WRITE_BYTES / 1024 / 1024} MiB of content; for binary or larger files use get_upload_link. By default it refuses to replace an existing file. To replace one safely, pass the etag from get_item or read_text as expectedEtag; the write is refused if the file changed since. overwrite: true replaces whatever is there.`,
  scope: McpScope.write,
  annotations: { ...additive, destructiveHint: true },
  input: z.object({
    path: pathInput.describe(
      "File path, including its name. The parent folder must exist.",
    ),
    content: z.string(),
    expectedEtag: z.string().max(100).optional(),
    overwrite: z.boolean().default(false),
  }),
  output: z.object({
    outcome: z.enum(["created", "replaced"]),
    entry: entryOutput,
    etag: z.string(),
  }),
  *run({ access, context }, input) {
    if (Buffer.byteLength(input.content) > MAX_TEXT_WRITE_BYTES)
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message: `The content is larger than ${MAX_TEXT_WRITE_BYTES / 1024 / 1024} MiB. Nothing was written. Upload it with get_upload_link instead.`,
      });
    const target = yield* resolve(input.path);
    const name = fileNameSchema.safeParse(
      target.relative.split("/").pop() ?? "",
    );
    if (!name.success)
      return yield* new DriveRefusal({
        code: "BAD_REQUEST",
        message:
          "Choose a file name without control characters. The name .nimbus is reserved. Nothing was written.",
      });
    // Checked again inside the commit lock; this avoids staging content that cannot be written.
    yield* authorize(yield* access(), target.relative, "write");
    const outcome = yield* Effect.acquireUseRelease(
      stageFileEffect(input.content),
      (staged) =>
        commitStagedFileEffect(
          {
            userId: context.userId,
            authorize: access,
            drive: context.drive,
          },
          target.relative,
          staged,
          (current) =>
            input.expectedEtag !== undefined
              ? current !== null && fileTag(current) === input.expectedEtag
              : input.overwrite || current === null,
        ),
      (staged) => io("discard staged text", staged.discard),
    );
    if (outcome.kind === "created" || outcome.kind === "replaced") {
      const current = yield* access();
      return {
        outcome: outcome.kind,
        entry: toEntry({
          ...outcome.entry,
          permission: permissionFor(current, outcome.entry.path),
        }),
        etag: fileTag(outcome.entry),
      };
    }
    if (outcome.kind === "precondition_failed")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message:
          outcome.current === null
            ? `No file exists at ${target.relative}, so it does not match expectedEtag. Nothing was written. Omit expectedEtag to create it.`
            : input.expectedEtag !== undefined
              ? `${target.relative} changed since you read it (its etag is now ${fileTag(outcome.current)}). Nothing was written. Read it again, then retry with the new etag.`
              : `${target.relative} already exists. Nothing was written. Pass its etag as expectedEtag to replace it, or overwrite: true.`,
      });
    if (outcome.kind === "is_directory")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message: `${target.relative} is a folder. Nothing was written. Choose a file path inside it.`,
      });

    return yield* new DriveRefusal({
      code: "NOT_FOUND",
      message:
        "The parent folder does not exist. Nothing was written. Create it with create_folder first.",
    });
  },
});

const createFolder = defineEffectTool({
  name: "create_folder",
  title: "Create folder",
  description: "Create a folder inside an existing folder.",
  scope: McpScope.write,
  annotations: additive,
  input: z.object({
    parentPath: pathInput.default(""),
    name: z.string().max(255),
  }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    return {
      path: (yield* io("files.createFolder", () =>
        caller.files.createFolder({
          path: input.parentPath,
          name: input.name,
        }),
      )).path,
    };
  },
});

const rename = defineEffectTool({
  name: "rename_item",
  title: "Rename item",
  description:
    "Rename a file or folder in place. Its public links, file requests, direct sharing, and stars stay with it, including those on items inside a folder.",
  scope: McpScope.write,
  annotations: destructive,
  input: z.object({ path: pathInput, newName: z.string().max(255) }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    return {
      path: (yield* io("files.rename", () =>
        caller.files.rename({ path: input.path, newName: input.newName }),
      )).path,
    };
  },
});

const move = defineEffectTool({
  name: "move_item",
  title: "Move item",
  description:
    "Move a file or folder into another folder, keeping its name. Moving a folder needs admin permission on it. Its public links, file requests, direct sharing, and stars move with it, but access inherited from its old parent folders is replaced by the destination folder's.",
  scope: McpScope.write,
  annotations: destructive,
  input: z.object({ path: pathInput, destinationFolder: pathInput }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    const outcome = yield* io("files.move", () =>
      caller.files.move({
        sourcePath: input.path,
        destinationPath: input.destinationFolder,
      }),
    );
    if (outcome.kind === "clash")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message: `The destination folder already has an item named “${outcome.name}”. Nothing was moved. Rename or remove that item, or choose another folder.`,
      });
    // It changed on disk, but what carried over is not known: never claim either way.
    if (outcome.kind === "unknown")
      return yield* new DriveFailure({
        operation: "MCP tool",
        cause: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: outcome.message,
        }),
      });
    // Only a request naming a transfer can be cancelled, and these name none.
    if (outcome.kind === "cancelled")
      return yield* new DriveFailure({
        operation: "MCP tool",
        cause: new TRPCError({
          code: "CLIENT_CLOSED_REQUEST",
          message:
            "The transfer was cancelled before the item changed. Nothing was moved.",
        }),
      });
    return { path: outcome.path };
  },
});

const copy = defineEffectTool({
  name: "copy_item",
  title: "Copy item",
  description:
    "Copy a file or folder into another folder. A taken name gets a number added, such as \"report (1).txt\". It needs read permission on the item and write permission on the destination. The copy has the destination folder's permissions, without the original's public links, file requests, direct sharing, or stars.",
  scope: McpScope.write,
  annotations: additive,
  input: z.object({ path: pathInput, destinationFolder: pathInput }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    // Copies keep both on a clash, so the name is always free.
    const outcome = yield* io("files.copy", () =>
      caller.files.copy({
        sourcePath: input.path,
        destinationPath: input.destinationFolder,
        clash: "keep-both",
      }),
    );
    if (outcome.kind === "clash")
      return yield* new DriveRefusal({
        code: "CONFLICT",
        message: `The destination folder already has an item named “${outcome.name}”. Nothing was copied. Choose another folder.`,
      });
    // It changed on disk, but what carried over is not known: never claim either way.
    if (outcome.kind === "unknown")
      return yield* new DriveFailure({
        operation: "MCP tool",
        cause: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: outcome.message,
        }),
      });
    // Only a request naming a transfer can be cancelled, and these name none.
    if (outcome.kind === "cancelled")
      return yield* new DriveFailure({
        operation: "MCP tool",
        cause: new TRPCError({
          code: "CLIENT_CLOSED_REQUEST",
          message:
            "The transfer was cancelled before the item changed. Nothing was copied.",
        }),
      });
    return { path: outcome.path };
  },
});

const listVersions = defineEffectTool({
  name: "list_versions",
  title: "List file versions",
  description:
    "List earlier versions of a file, newest first. Nimbus keeps the previous content whenever a file is replaced, for up to 30 days and 25 versions per file.",
  scope: McpScope.read,
  annotations: readOnly,
  input: z.object({ path: pathInput }),
  output: z.object({
    versions: z.array(
      z.object({
        versionId: z.string(),
        size: z.number(),
        modifiedAt: z.string(),
        archivedAt: z.string(),
        archivedBy: z.string().nullable(),
      }),
    ),
  }),
  *run({ caller }, input) {
    const versions = yield* io("versions.list", () =>
      caller.versions.list({ path: input.path }),
    );
    return {
      versions: versions.map((version) => ({
        versionId: version.id,
        size: version.size,
        modifiedAt: isoTime(version.modifiedAt),
        archivedAt: isoTime(version.archivedAt),
        archivedBy: version.archivedBy,
      })),
    };
  },
});

const restoreVersion = defineEffectTool({
  name: "restore_version",
  title: "Restore a file version",
  description:
    "Replace a file's content with one of its earlier versions from list_versions. The current content is kept as a new version, so this can be undone.",
  scope: McpScope.write,
  annotations: destructive,
  input: z.object({ path: pathInput, versionId: z.uuid() }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    const target = yield* resolve(input.path);
    yield* io("versions.restore", () =>
      caller.versions.restore({
        path: target.relative,
        id: input.versionId,
      }),
    );
    return { path: target.relative };
  },
});

const trash = defineEffectTool({
  name: "move_to_trash",
  title: "Move to trash",
  description:
    "Move a file or folder to trash. It can be restored for 30 days with restore_from_trash. It leaves every public link for good, and a link left with nothing is turned off; restoring it does not bring links back. While it is in trash its file requests, direct sharing, and stars stop working; restoring it brings them back.",
  scope: McpScope.write,
  annotations: destructive,
  input: z.object({ path: pathInput }),
  output: z.object({ trashId: z.string(), originalPath: z.string() }),
  *run({ caller }, input) {
    const { path, trashId } = yield* io("files.delete", () =>
      caller.files.delete({ path: input.path }),
    );
    return { trashId, originalPath: path };
  },
});

const restore = defineEffectTool({
  name: "restore_from_trash",
  title: "Restore from trash",
  description:
    "Restore a trashed item to its original location. The original parent folder must exist and nothing may occupy the original path.",
  scope: McpScope.write,
  annotations: additive,
  input: z.object({ trashId: z.uuid() }),
  output: z.object({ path: z.string() }),
  *run({ caller }, input) {
    return {
      path: (yield* io("trash.restore", () =>
        caller.trash.restore({ id: input.trashId }),
      )).path,
    };
  },
});

const star = defineEffectTool({
  name: "set_starred",
  title: "Star or unstar",
  description:
    "Star or unstar a file or folder for yourself. Starred items appear under Starred in Nimbus.",
  scope: McpScope.write,
  annotations: idempotentChange,
  input: z.object({ path: pathInput, starred: z.boolean() }),
  output: z.object({ path: z.string(), starred: z.boolean() }),
  *run({ caller }, input) {
    const target = yield* resolve(input.path);
    yield* io("catalog.bookmark", () =>
      caller.catalog.bookmark({
        path: target.relative,
        starred: input.starred,
      }),
    );
    return { path: target.relative, starred: input.starred };
  },
});

export const fileTools = [
  listFolder,
  stat,
  search,
  readText,
  downloadLink,
  uploadLink,
  sharedWithMe,
  listTrash,
  writeText,
  createFolder,
  rename,
  move,
  copy,
  trash,
  restore,
  star,
  listVersions,
  restoreVersion,
];
