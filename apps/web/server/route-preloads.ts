/**
 * Preload hints for the page at an address. The router loads a page's code-split route chunks
 * and its first data only after the app entry has run; listing them in the HTML lets the
 * browser fetch them while the entry downloads. Routes come from the route files and their
 * chunks from the Vite build manifest, so this follows the routes without a second list. A
 * route that only redirects, such as `/home`, has no chunk of its own but is still a page.
 */
type Manifest = Record<string, unknown>;

type Segment =
  | { kind: "static"; value: string }
  | { kind: "param" }
  | { kind: "splat" };

/**
 * What a page needs first: `files` and `settings` pages are signed-in and check the session,
 * and file browser pages also read the browsing preferences.
 */
export type PageKind = "files" | "settings" | "signed-in" | "public";

/** The page an address names, with the code-split chunks it loads beyond the entry. */
export type PageRoute = { kind: PageKind; chunks: string[] };

type RoutePreload = PageRoute & { segments: Segment[] };

export type RoutePreloads = {
  /** The page at `pathname`, or null when no route matches it. */
  match(pathname: string): PageRoute | null;
  /**
   * `<link>` tags for the page at `pathname`, or "" when nothing is known about it. `data` are
   * requests the page will make first, such as its folder listing.
   */
  links(pathname: string, data: readonly string[]): string;
  /**
   * `<link rel="modulepreload">` tags for the code that `source`, a module loaded with
   * `import()`, needs beyond what the page from the HTML entry `entry` loads; "" without a build.
   */
  lazyModule(source: string, entry: string): string;
};

function kindOf(file: string): PageKind {
  const name = file.slice(routePrefix.length, -".tsx".length);
  if (name.startsWith("_authed/_files/")) return "files";
  if (name.startsWith("_authed/settings")) return "settings";
  if (name.startsWith("_authed/")) return "signed-in";
  return "public";
}

const routePrefix = "routes/";
/**
 * File pages draw each entry's icon with code they import lazily, and hold a listing back until
 * its icons are ready (file-icons.tsx); fetching it with the page's own chunks keeps that wait
 * off the page's critical path.
 */
const entryIconsModule = "app/drive/files/file-icon-theme.tsx";
const splitSuffix = "?tsr-split=component";

const modulePreload = (file: string) =>
  `<link rel="modulepreload" crossorigin href="/${file}">`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function parse(file: string): Segment[] {
  return file
    .slice(routePrefix.length, -".tsx".length)
    .split("/")
    .filter((part) => !part.startsWith("_") && part !== "index")
    .map((part): Segment =>
      part === "$"
        ? { kind: "splat" }
        : part.startsWith("$")
          ? { kind: "param" }
          : { kind: "static", value: part },
    );
}

/** Literal segments outrank parameters, which outrank a splat, as in the router. */
function rank(segments: Segment[]) {
  return segments.map((segment) =>
    segment.kind === "static" ? 2 : segment.kind === "param" ? 1 : 0,
  );
}

function matches(segments: Segment[], parts: string[]) {
  for (const [index, segment] of segments.entries()) {
    if (segment.kind === "splat") return true;
    const part = parts[index];
    if (part === undefined) return false;
    if (segment.kind === "static" && segment.value !== part) return false;
  }
  return parts.length === segments.length;
}

export const RoutePreloads = {
  /** Routes from the route files themselves, without chunks; development has no build. */
  fromRouteFiles(files: string[]): RoutePreloads {
    return RoutePreloads.fromManifest({}, files);
  },

  /**
   * The routes in `files`, relative to the routes folder, with their chunks from `manifest`,
   * leaving out files the page already loads.
   */
  fromManifest(value: unknown, files: readonly string[]): RoutePreloads {
    if (!isRecord(value))
      throw new Error(
        "The client build manifest is not an object. Run `bun run build` again, then restart Nimbus.",
      );
    const manifest: Manifest = value;
    const chunk = (key: string) => {
      const entry = manifest[key];
      return isRecord(entry) ? entry : undefined;
    };
    const fileOf = (key: string) => {
      const file = chunk(key)?.file;
      return typeof file === "string" ? file : undefined;
    };
    const collect = (key: string, into: Set<string>) => {
      const file = fileOf(key);
      if (!file?.endsWith(".js") || into.has(file)) return;
      into.add(file);
      const imports = chunk(key)?.imports;
      if (isStringArray(imports))
        for (const imported of imports) collect(imported, into);
    };
    const entry = new Set<string>();
    collect("index.html", entry);
    const split = new Set(
      Object.keys(manifest)
        .filter(
          (key) => key.startsWith(routePrefix) && key.endsWith(splitSuffix),
        )
        .map((key) => key.slice(0, -splitSuffix.length)),
    );
    const routeFiles = [
      ...new Set([...split, ...files.map((file) => `${routePrefix}${file}`)]),
    ];
    const routes: RoutePreload[] = routeFiles
      .filter(
        (file) =>
          !routeFiles.some((other) =>
            other.startsWith(`${file.slice(0, -4)}/`),
          ),
      )
      .map((file) => {
        const files = new Set<string>();
        const parts = file.slice(0, -".tsx".length).split("/");
        for (let depth = 2; depth <= parts.length; depth++) {
          const ancestor = `${parts.slice(0, depth).join("/")}.tsx`;
          if (split.has(ancestor)) collect(ancestor + splitSuffix, files);
        }
        if (kindOf(file) === "files") collect(entryIconsModule, files);
        return {
          segments: parse(file),
          kind: kindOf(file),
          chunks: [...files].filter((name) => !entry.has(name)),
        };
      })
      .sort((a, b) => {
        const [x, y] = [rank(a.segments), rank(b.segments)];
        for (let index = 0; index < Math.max(x.length, y.length); index++) {
          const difference = (y[index] ?? -1) - (x[index] ?? -1);
          if (difference !== 0) return difference;
        }
        return 0;
      });
    const match = (pathname: string) => {
      const parts = pathname.split("/").filter(Boolean);
      return (
        routes.find((candidate) => matches(candidate.segments, parts)) ?? null
      );
    };
    return {
      match: (pathname) => {
        const route = match(pathname);
        return route && { kind: route.kind, chunks: route.chunks };
      },
      links(pathname, requests) {
        const route = match(pathname);
        if (!route) return "";
        return [
          ...requests.map(
            (href) =>
              `<link rel="preload" as="fetch" crossorigin href="${href}">`,
          ),
          ...route.chunks.map(modulePreload),
        ].join("");
      },
      lazyModule(source, entryFile) {
        const own = new Set<string>();
        collect(entryFile, own);
        const files = new Set<string>();
        collect(source, files);
        return [...files]
          .filter((file) => !own.has(file))
          .map(modulePreload)
          .join("");
      },
    };
  },
} as const;
