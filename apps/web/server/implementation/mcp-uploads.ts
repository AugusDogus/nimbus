import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import { lookupAccess } from "@nimbus/api/access";
import {
  authorize,
  entry,
  resolve,
  Drive,
  DriveFailure,
  DriveRefusal,
  io,
  check,
} from "@nimbus/api/drive-runtime";

import type { FileEntry } from "@nimbus/api/file-browser";
import {
  commitStagedFileEffect,
  fileTag,
  stageFileEffect,
  type StagedFile,
} from "@nimbus/api/file-content";
import { fileNameSchema } from "@nimbus/api/file-name";
import { withMutation } from "@nimbus/api/file-mutations";

import { Homes } from "@nimbus/api/homes";
import { McpScope } from "@nimbus/api/mcp-scope";
import { ServerRun } from "@nimbus/api/server-run";
import { numberedName } from "@nimbus/api/numbered-name";
import { UploadDestination } from "@nimbus/api/upload-destination";
import { uploads } from "../upload-publish";
import { UploadClaims } from "../mcp/upload-claims";
import type { McpUploadContext } from "../mcp/upload";
import { liveConnectionUserEffect } from "./mcp-connections";
import { MAX_RUNNING_PER_LINK, type makeAdmission } from "./mcp-upload-claims";
import { guardTransport } from "../mcp/request-guard";
import { UploadLink } from "../mcp/upload-link";

type Identity = { dev: number; ino: number };
type Body = {
  stream: ReadableStream<Uint8Array>;
  state: { failure: { kind: "none" | "floor" | "interrupted" } };
  finish: () => void;
};
export class McpUploads extends Context.Service<
  McpUploads,
  {
    readonly context: Omit<McpUploadContext, "capacity">;
    withClaim: ReturnType<typeof makeAdmission>;
    pending: () => number;
    receive: (
      stream: ReadableStream<Uint8Array>,
      budget: { spare: number; reserved: number } | null,
      folder: string,
    ) => Body;
    landingFolder: (absolute: string) => Effect.Effect<string, DriveFailure>;
    versionNeedsCopy: (folder: string) => Effect.Effect<boolean, DriveFailure>;
    spare: (folder: string) => Effect.Effect<number | null, DriveFailure>;
    stat: (file: string) => Effect.Effect<Identity, DriveFailure>;
    holds: (
      relative: string,
      incoming: Identity,
    ) => Effect.Effect<"yes" | "no" | "unknown">;
    below: (base: string, parent: string) => string;
  }
>()("@nimbus/web/server/implementation/mcp-uploads/McpUploads") {}
const reply = (
  status: number,
  body:
    | { error: string }
    | {
        outcome: "created" | "replaced";
        path: string;
        size: number;
        etag: string;
      },
) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status: number, message: string) =>
  reply(status, { error: message });

const newLink = "Call get_upload_link for a new link.";
export const noSpace = () =>
  refuse(
    507,
    "The server does not have enough free space for this file. Nothing was saved. Free some space or ask a server administrator to add storage, then upload again.",
  );

type Place =
  | { kind: "place"; path: string; relative: string }
  | { kind: "refused"; status: number; message: string };

function place(destination: UploadDestination, rest: string): Place {
  if (destination.kind === "file")
    return rest === ""
      ? { kind: "place", path: destination.path, relative: "" }
      : {
          kind: "refused",
          status: 404,
          message:
            "This link uploads one file. Nothing was saved. PUT to the link URL itself, with nothing after it.",
        };
  const segments = rest.split("/");
  if (
    rest === "" ||
    !segments.every(
      (segment) =>
        fileNameSchema.safeParse(segment).success && segment === segment.trim(),
    )
  )
    return {
      kind: "refused",
      status: 400,
      message:
        'Add the file\'s path below the folder to the link URL, as <url>/<folder>/<name>. Each part must be a name: not empty, ".", ".." or .nimbus, without control characters or leading or trailing spaces. Nothing was saved.',
    };
  return {
    kind: "place",
    path: [destination.path, rest].filter(Boolean).join("/"),
    relative: rest,
  };
}

const entryOrNull = (relative: string) =>
  entry(relative).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? Effect.succeed(null) : error,
    }),
  );
function conflict(
  rule: UploadDestination["rule"],
  relative: string,
  current: FileEntry | null,
): { status: number; message: string } | null {
  if (rule.kind === "keep-both") return null;
  if (current?.type === "dir")
    return {
      status: 409,
      message: `${relative} is a folder. Nothing was saved. Upload to a file path inside it.`,
    };
  if (UploadDestination.accepts(rule, current)) return null;
  if (rule.kind === "match")
    return {
      status: 412,
      message:
        current === null
          ? `No file exists at ${relative}, so it does not match expectedEtag. Nothing was saved. ${newLink} Omit expectedEtag to create it.`
          : `${relative} changed since you read it (its etag is now ${fileTag(current)}). Nothing was saved. Read it again, then call get_upload_link with the new etag.`,
    };
  return {
    status: 409,
    message: `${relative} already exists. Nothing was saved. To replace it, call get_upload_link with its etag as expectedEtag or with onConflict "overwrite"; "keep-both" saves the upload under a numbered name.`,
  };
}

const disconnected =
  "The connection that created this link was disconnected, lost the permission to change files, or its account is disabled. Nothing was saved. Reconnect the client, then call get_upload_link again.";

const accessFor = Effect.fn("McpUpload.access")(function* (link: UploadLink) {
  const { context } = yield* McpUploads;
  const userId = yield* liveConnectionUserEffect(
    context.db,
    link.grantId,
    McpScope.write,
  ).pipe(
    Effect.mapError(
      ({ operation, cause }) => new DriveFailure({ operation, cause }),
    ),
  );
  if (userId === null || userId !== link.userId)
    return yield* new DriveRefusal({
      code: "FORBIDDEN",
      message: disconnected,
    });
  return yield* lookupAccess(context.drive, userId);
});

const upload = Effect.fn("McpUpload.upload")(function* (
  request: Request,
  link: UploadLink,
  target: { path: string; relative: string },
  key: string,
) {
  const { context, withClaim } = yield* McpUploads;
  const access = yield* accessFor(link);
  const drive = yield* Drive;
  const named = yield* drive.locate(target.path);
  yield* authorize(access, named.relative, "write");
  yield* Homes.requireNotReservedEffect(context.drive, named.relative);
  const destination = yield* resolve(named.relative);
  return yield* withClaim(
    link.nonce,
    {
      reserve: () =>
        UploadClaims.reserve(
          context.db,
          key,
          link.expiresAt,
          ServerRun.processId(),
          context.now,
        ),
      commit: () => UploadClaims.commit(context.db, key),
      release: () => UploadClaims.release(context.db, key),
    },
    (claim) => {
      if (claim.kind === "busy")
        return Effect.succeed(
          refuse(
            429,
            `This link is already running ${MAX_RUNNING_PER_LINK} uploads. Nothing was saved. Upload at most ${MAX_RUNNING_PER_LINK} files at once, and send this one when another finishes.`,
          ),
        );
      if (claim.kind === "committed")
        return Effect.succeed(
          refuse(
            410,
            `This link already uploaded ${destination.relative}, or was uploading it when its server stopped. Nothing was saved this time. ${newLink}`,
          ),
        );
      if (claim.kind === "running")
        return Effect.succeed(
          refuse(
            409,
            "Another upload of this path with this link is still running. Nothing was saved. Wait for it to finish, or call get_upload_link for a new link.",
          ),
        );
      if (claim.kind === "expired")
        return Effect.succeed(
          refuse(
            410,
            `This upload link has expired: each upload must start before its expiresAt. Nothing was saved. ${newLink}`,
          ),
        );
      return receiveAndCommit(request, link, destination, claim.commit);
    },
  );
});

type MarkCommitted = () => Effect.Effect<void, DriveFailure>;

const receiveAndCommit = Effect.fn("McpUpload.receiveAndCommit")(function* (
  request: Request,
  link: UploadLink,
  destination: { absolute: string; relative: string },
  markCommitted: MarkCommitted,
) {
  const host = yield* McpUploads;
  const current = yield* entryOrNull(destination.relative);
  const early = conflict(link.destination.rule, destination.relative, current);
  if (early) return refuse(early.status, early.message);

  const folder = yield* host.landingFolder(destination.absolute);
  const spare = yield* host.spare(folder);

  const reserved =
    current?.type === "file" &&
    (link.destination.rule.kind === "overwrite" ||
      link.destination.rule.kind === "match") &&
    (yield* host.versionNeedsCopy(folder))
      ? (current.size ?? 0)
      : 0;
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (
    spare !== null &&
    (spare <= 0 ||
      host.pending() +
        reserved +
        (Number.isSafeInteger(declared) ? declared : 0) >
        spare)
  )
    return noSpace();

  return yield* Effect.acquireUseRelease(
    check(
      "start upload stream",
      () =>
        request.body &&
        host.receive(
          request.body,
          spare === null ? null : { spare, reserved },
          folder,
        ),
    ),
    (body) => stageAndCommit(request, link, destination, markCommitted, body),
    (body) => Effect.sync(() => body?.finish()),
  );
});

const stageAndCommit = Effect.fn("McpUpload.stageAndCommit")(function* (
  request: Request,
  link: UploadLink,
  destination: { absolute: string; relative: string },
  markCommitted: MarkCommitted,
  body: Body | null,
) {
  const stage = stageFileEffect(
    body?.stream ?? null,
    destination.absolute,
  ).pipe(
    Effect.catchTags({
      DriveFailure: (error) => {
        const failure = body?.state.failure.kind;
        if (failure === "floor") return Effect.succeed(noSpace());
        if (failure === "interrupted" || request.signal.aborted)
          return Effect.succeed(
            refuse(
              400,
              "The upload stopped before all of its bytes arrived. Nothing was saved. Upload the file again; the link still works until it expires.",
            ),
          );
        return error;
      },
    }),
  );
  return yield* Effect.acquireUseRelease(
    stage,
    (staged) =>
      staged instanceof Response
        ? Effect.succeed(staged)
        : commit(link, destination.relative, staged, markCommitted),
    (staged) =>
      staged instanceof Response
        ? Effect.void
        : io("discard staged upload", staged.discard),
  );
});

const commit = Effect.fn("McpUpload.commit")(function* (
  link: UploadLink,
  relative: string,
  staged: StagedFile,
  markCommitted: MarkCommitted,
) {
  const host = yield* McpUploads;
  const { context } = host;
  const credentials = {
    userId: link.userId,
    drive: context.drive,
    authorize: () => accessFor(link),
  };
  const rule = link.destination.rule;
  const separator = relative.lastIndexOf("/");
  const parent = separator < 0 ? "." : relative.slice(0, separator);
  const name = relative.slice(separator + 1);
  const incoming = yield* host.stat(staged.path);
  let foldersCreated = false;
  for (let index = 0; ;) {
    const candidate = [
      parent === "." ? "" : parent,
      numberedName(name, index, true),
    ]
      .filter(Boolean)
      .join("/");
    const outcome = yield* commitStagedFileEffect(
      credentials,
      candidate,
      staged,
      (current) => UploadDestination.accepts(rule, current),
    ).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit))
          return exit.value.kind === "created" || exit.value.kind === "replaced"
            ? markCommitted()
            : Effect.void;
        // external: A rename can succeed before a later version or journal write fails.
        return host
          .holds(candidate, incoming)
          .pipe(
            Effect.flatMap((held) =>
              held === "no" ? Effect.void : markCommitted(),
            ),
          );
      }),
    );
    if (outcome.kind === "created" || outcome.kind === "replaced") {
      return reply(outcome.kind === "created" ? 201 : 200, {
        outcome: outcome.kind,
        path: outcome.entry.path,
        size: outcome.entry.size,
        etag: fileTag(outcome.entry),
      });
    }
    if (outcome.kind === "missing_parent") {
      if (link.destination.kind === "folder" && !foldersCreated) {
        const base = link.destination.path;
        const below = host.below(base, parent);
        yield* withMutation(
          [],
          { userId: link.userId },
          accessFor(link).pipe(
            Effect.flatMap((access) =>
              uploads.folders(
                context.drive,
                access,
                base,
                below === "." ? "" : below,
                link.userId,
              ),
            ),
          ),
          { within: [base] },
        );
        foldersCreated = true;
        continue;
      }
      return refuse(
        409,
        "The folder for this file no longer exists. Nothing was saved. Create it with create_folder, then call get_upload_link again.",
      );
    }
    if (rule.kind === "keep-both") {
      index++;
      continue;
    }
    const refusal = conflict(
      rule,
      candidate,
      outcome.kind === "precondition_failed" ? outcome.current : null,
    ) ?? {
      status: 409,
      message: `${candidate} is a folder. Nothing was saved. Upload to a file path inside it.`,
    };
    return refuse(refusal.status, refusal.message);
  }
});

export const handleUpload = Effect.fn("McpUpload.handle")(function* (
  request: Request,
  params: { token: string; rest: string },
) {
  const { context } = yield* McpUploads;
  const transport = guardTransport(request, context.origins);
  if (!transport.allowed) return refuse(transport.status, transport.message);

  if (/[?#]/.test(request.url))
    return refuse(
      400,
      "The upload URL contains a raw ? or #, which would cut the file's name short. Nothing was saved. Percent-encode them in file names as %3F and %23.",
    );
  const check = UploadLink.verify(context.secret, params.token, {
    now: context.now(),
    startedAt: context.startedAt,
  });
  if (check.kind === "invalid")
    return refuse(
      404,
      `This upload link is not valid. Nothing was saved. ${newLink}`,
    );
  if (check.kind === "restarted")
    return refuse(
      410,
      `This upload link was made before the Nimbus server restarted, so it no longer works. Nothing was saved. ${newLink}`,
    );
  if (check.kind === "expired")
    return refuse(
      410,
      `This upload link has expired: each upload must start before its expiresAt. Nothing was saved. ${newLink}`,
    );
  const { link } = check;
  const target = place(link.destination, params.rest);
  if (target.kind === "refused") return refuse(target.status, target.message);

  return yield* upload(
    request,
    link,
    target,
    UploadLink.commitKey(link, target.relative),
  );
});
