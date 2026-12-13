import { sessions } from "@/lib/auth";
import { accepted } from "@/server/static-files";
import { IconThemeFiles } from "@/server/icon-themes/icon-theme-files";
import { io } from "@nimbus/api/drive-runtime";
import * as Effect from "effect/Effect";
import { directoryFor, missingFile } from "../implementation/folder-icons";
import { iconFiles, iconFile, plain } from "../icon-themes/serving";

const headers = (name: string) => ({
  "Content-Type": IconThemeFiles.contentType(name),
  "Cache-Control": "private, max-age=31536000, immutable",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
});

const serve = Effect.fn("IconThemes.serve")(function* (
  request: Request,
  theme: string,
  file: string,
) {
  const session = yield* io("read icon theme session", () =>
    sessions.get(request.headers),
  );
  const directory = yield* directoryFor(session?.user.id, theme, file);
  if (file.endsWith(".json")) {
    const encodings = accepted(request.headers.get("accept-encoding"));
    for (const [encoding, suffix] of [
      ["br", ".br"],
      ["gzip", ".gz"],
    ] as const) {
      if (!encodings[encoding]) continue;
      const compressed = yield* iconFile(directory, file, suffix);
      if (compressed)
        return new Response(compressed, {
          headers: {
            ...headers(file),
            "Content-Encoding": encoding,
            Vary: "Accept-Encoding",
          },
        });
    }
  }
  const body = yield* iconFile(directory, file);
  if (!body) return plain(404, missingFile);
  return new Response(body, {
    headers: {
      ...headers(file),
      ...(file.endsWith(".json") ? { Vary: "Accept-Encoding" } : {}),
    },
  });
});

export async function GET(
  request: Request,
  context: { params: Promise<{ theme: string; file: string }> },
) {
  const { theme, file } = await context.params;
  return serve(request, theme, file).pipe(
    Effect.provide(iconFiles),
    Effect.catchTags({
      IconRequestFailure: ({ status, message }) =>
        Effect.succeed(plain(status, message)),
    }),
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
}
