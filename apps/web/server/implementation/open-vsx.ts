import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { refused } from "./appearance";
import type { DriveRefusal } from "@nimbus/api/drive-runtime";
import { Detail, extensionPart, Manifest, Search } from "../contracts/open-vsx";

export class Registry extends Context.Service<
  Registry,
  {
    readonly path: (...parts: string[]) => Effect.Effect<URL, DriveRefusal>;
    readonly request: (
      url: URL,
      limit: number,
      signal?: AbortSignal,
    ) => Effect.Effect<Uint8Array, DriveRefusal>;
    readonly sha256: (bytes: Uint8Array) => string;
  }
>()("@nimbus/web/server/implementation/open-vsx/Registry") {}

const isIdentifier = Schema.is(extensionPart);
const decodeSearch = Schema.decodeUnknownOption(Schema.fromJsonString(Search));
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Manifest),
);
const decodeDetail = Schema.decodeUnknownOption(Schema.fromJsonString(Detail));

const inspect = Effect.fn("OpenVsx.inspect")(function* (
  extension: (typeof Search.Type.extensions)[number],
  signal?: AbortSignal,
) {
  const host = yield* Registry;
  const manifest = yield* host.path(
    extension.namespace,
    extension.name,
    extension.version,
    "file",
    "package.json",
  );
  const bytes = yield* host.request(manifest, 2 * 1024 * 1024, signal);
  const parsed = decodeManifest(new TextDecoder().decode(bytes));
  if (Option.isNone(parsed) || !parsed.value.contributes?.iconThemes?.length)
    return null;
  return {
    namespace: extension.namespace,
    name: extension.name,
    version: extension.version,
    displayName: extension.displayName ?? extension.name,
    description: extension.description ?? null,
  };
});

export const search = Effect.fn("OpenVsx.search")(function* (
  query: string,
  signal?: AbortSignal,
) {
  const host = yield* Registry;
  const url = yield* host.path("-", "search");
  url.search = new URLSearchParams({
    query: query.trim(),
    category: "Themes",
    size: "24",
    sortBy: "relevance",
  }).toString();
  const response = yield* host.request(url, 1024 * 1024, signal);
  const parsed = decodeSearch(new TextDecoder().decode(response));
  if (Option.isNone(parsed))
    return yield* refused(
      "Open VSX returned an unreadable search result. Try again shortly.",
    );
  const checked = yield* Effect.forEach(
    parsed.value.extensions,
    (entry) =>
      inspect(entry, signal).pipe(
        Effect.catchTags({ DriveRefusal: () => Effect.succeed(null) }),
      ),
    { concurrency: 24 },
  );
  return checked.filter((entry) => entry !== null).slice(0, 12);
});

export const download = Effect.fn("OpenVsx.download")(function* (
  namespace: string,
  name: string,
  options: { limit: number; pinned?: { version: string; sha256: string } },
) {
  if (!isIdentifier(namespace) || !isIdentifier(name))
    return yield* refused("That is not an Open VSX extension name.");
  const host = yield* Registry;
  let version = options.pinned?.version;
  let displayName = name;
  if (!version) {
    const url = yield* host.path(namespace, name);
    const detail = yield* host.request(url, 1024 * 1024);
    const parsed = decodeDetail(new TextDecoder().decode(detail));
    if (Option.isNone(parsed))
      return yield* refused(
        "Open VSX returned unreadable details for this extension. Try again shortly.",
      );
    version = parsed.value.version;
    displayName = parsed.value.displayName ?? name;
  }
  const file = `${namespace}.${name}-${version}`;
  const vsix = yield* host.path(
    namespace,
    name,
    version,
    "file",
    `${file}.vsix`,
  );
  let expected = options.pinned?.sha256;
  if (!expected) {
    const checksum = yield* host.path(
      namespace,
      name,
      version,
      "file",
      `${file}.sha256`,
    );
    const published = yield* Effect.option(host.request(checksum, 1024));
    if (Option.isSome(published)) {
      const text =
        new TextDecoder().decode(published.value).trim().split(/\s+/)[0] ?? "";
      if (!/^[a-f0-9]{64}$/i.test(text))
        return yield* refused(
          "Open VSX published an unreadable checksum for this extension. Nothing was installed.",
        );
      expected = text.toLowerCase();
    }
  }
  const bytes = yield* host.request(vsix, options.limit);
  if (expected && host.sha256(bytes) !== expected)
    return yield* refused(
      `The downloaded ${displayName} does not match the checksum Open VSX publishes, so it was discarded. Try again later. Nothing was installed.`,
    );
  return { namespace, name, version, displayName, bytes };
});
