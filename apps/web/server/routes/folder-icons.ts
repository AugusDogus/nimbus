import * as Effect from "effect/Effect";
import * as NodeZlib from "node:zlib";
import { check, io } from "@nimbus/api/drive-runtime";
import { fileListInput } from "@/lib/file-list-request";
import { httpError } from "@/server/http-files";
import { PageBootstrap } from "@/server/page-bootstrap";
import { accepted } from "@/server/static-files";
import { folderIcons } from "../implementation/folder-icons";
import { iconFiles, plain } from "../icon-themes/serving";

const serve = Effect.fn("FolderIcons.serve")(function* (
  request: Request,
  theme: string,
) {
  const { caller, session } = yield* PageBootstrap.forRequestEffect(request);
  const body = yield* folderIcons(
    session?.user.id,
    theme,
    io("list folder icons", () => {
      const folder = new URL(request.url).searchParams.get("path") ?? "";
      return caller.files.list(fileListInput(folder, false));
    }),
  );
  return yield* check("encode folder icon response", () => {
    const json = JSON.stringify(body);
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      Vary: "Accept-Encoding",
    };
    return accepted(request.headers.get("accept-encoding")).gzip
      ? new Response(NodeZlib.gzipSync(json), {
          headers: { ...headers, "Content-Encoding": "gzip" },
        })
      : new Response(json, { headers });
  });
});

export async function GET(
  request: Request,
  context: { params: Promise<{ theme: string }> },
) {
  const { theme } = await context.params;
  return serve(request, theme).pipe(
    Effect.provide(iconFiles),
    Effect.catchTags({
      IconRequestFailure: ({ status, message }) =>
        Effect.succeed(plain(status, message)),
      DriveFailure: ({ cause }) => Effect.sync(() => httpError(cause)),
    }),
    Effect.runPromise,
  );
}
