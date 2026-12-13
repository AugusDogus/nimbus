import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import { io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { refused, requireValue } from "../implementation/appearance";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BuiltInIconThemeId } from "@/lib/icon-themes";
import { getConfigRoot } from "../storage-paths";
import { IconThemeArchive, keptFile } from "./icon-theme-archive";
import { IconThemeCompiler, type CompileResult } from "./icon-theme-compiler";
import { IconThemeFiles } from "./icon-theme-files";
import { OpenVsxClient } from "./open-vsx-client";

/**
 * Where the built-in icon sets come from. Material ships with Nimbus, compiled at build time
 * from the `material-icon-theme` package into `dist/icon-themes`, which the build writes after
 * Vite lists the files it serves, so it is never public. The other sets are fetched from Open
 * VSX the first time someone chooses them, at the pinned version and checksum, and kept under
 * the config root for every account.
 */
type Source =
  | { kind: "bundled"; themePath: string }
  | {
      kind: "open-vsx";
      namespace: string;
      name: string;
      version: string;
      sha256: string;
      dark: string;
      light?: string;
    };

const sources: Record<Exclude<BuiltInIconThemeId, "lucide">, Source> = {
  material: {
    kind: "bundled",
    themePath: "extension/dist/material-icons.json",
  },
  catppuccin: {
    kind: "open-vsx",
    namespace: "Catppuccin",
    name: "catppuccin-vsc-icons",
    version: "1.26.0",
    sha256: "57566136d0a8ba8d040eb6e5be866c88ccbb04f3d219d3a7e52a19978900ff3d",
    dark: "catppuccin-mocha",
    light: "catppuccin-latte",
  },
  "vscode-icons": {
    kind: "open-vsx",
    namespace: "vscode-icons-team",
    name: "vscode-icons",
    version: "13.0.0",
    sha256: "89aa767f87f09dc966efe2e70bed20321d5cb5b2f43fd413598fb6913a9f99c5",
    dark: "vscode-icons",
  },
  symbols: {
    kind: "open-vsx",
    namespace: "miguelsolorio",
    name: "symbols",
    version: "0.0.26",
    sha256: "4607d914804c262ed8a722f3d024befe33174f777ed64fb2dbaf4f8bfaec49a3",
    dark: "symbols",
  },
};
export type ThemedBuiltIn = keyof typeof sources;
export const isThemedBuiltIn = (id: string): id is ThemedBuiltIn =>
  Object.hasOwn(sources, id);

const appRoot = fileURLToPath(new URL("../../", import.meta.url));
const packageRoot = path.join(appRoot, "node_modules/material-icon-theme");
/** The build's output, beside the built client. */
export const bundledRoot = path.join(appRoot, "dist/icon-themes");
/** Development servers have no build; they compile Material once into this cache. */
const developmentRoot = path.join(
  appRoot,
  "node_modules/.cache/nimbus-icon-themes",
);

/** The `material-icon-theme` package as the archive layout the compiler reads. */
async function packageFiles(root: string): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  // Sorted, so every build writes the same manifest and browsers keep their cached copy.
  for (const relative of (await readdir(root, { recursive: true })).sort()) {
    const name = `extension/${relative.split(path.sep).join("/")}`;
    if (!keptFile(name)) continue;
    const absolute = path.join(root, relative);
    if (!(await stat(absolute)).isFile()) continue;
    files.set(name, new Uint8Array(await readFile(absolute)));
  }
  return files;
}

/** Compiles the bundled sets into `root`. The build runs this; so does a development server. */
const buildBundledEffect = Effect.fn("Appearance.buildBundled")(function* (
  root: string,
): Effect.fn.Return<CompileResult<{ bytes: number }>, DriveFailure> {
  const source = sources.material;
  if (source.kind !== "bundled")
    return { ok: false, error: "Material is not bundled." };
  if (!existsSync(packageRoot))
    return {
      ok: false,
      error: `The material-icon-theme package is not installed at ${packageRoot}. Run \`bun install\`, then build again.`,
    };
  const files = yield* io("read bundled Material icons", () =>
    packageFiles(packageRoot),
  );
  const compiled = IconThemeCompiler.compile(files, {
    dark: source.themePath,
  });
  if (!compiled.ok) return compiled;
  const target = path.join(root, "material");
  yield* io("remove previous Material icons", () =>
    IconThemeFiles.remove(target),
  );
  const written = yield* io("publish Material icons", () =>
    IconThemeFiles.write(target, compiled.value, 0o755),
  );
  return { ok: true, value: { bytes: written.bytes } };
}, Effect.uninterruptible);

const buildBundled = (root: string) =>
  buildBundledEffect(root).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );
const development = buildBundledEffect(developmentRoot).pipe(
  Effect.cached,
  Effect.runSync,
);
const production = process.env.NODE_ENV === "production";

/** The bundled sets' directory, compiling them first on a development server. */
const bundledDirectory = Effect.fn("Appearance.bundledDirectory")(function* () {
  if (production) return existsSync(bundledRoot) ? bundledRoot : null;
  if (existsSync(path.join(developmentRoot, "material")))
    return developmentRoot;
  const built = yield* development;
  return built.ok ? developmentRoot : null;
});

const downloadedRoot = () =>
  path.join(getConfigRoot(), "icon-themes", "built-in");

/** Fetches, checks and compiles a downloadable built-in set, once per server. */
const install = Effect.fn("Appearance.installBuiltIn")(function* (
  id: ThemedBuiltIn,
) {
  const source = sources[id];
  if (source.kind !== "open-vsx")
    return yield* refused("Material is not downloadable.");
  const directory = path.join(downloadedRoot(), `${id}-${source.version}`);
  const downloaded = yield* OpenVsxClient.downloadEffect(
    source.namespace,
    source.name,
    {
      limit: 40 * 1024 * 1024,
      pinned: { version: source.version, sha256: source.sha256 },
    },
  );
  const archive = IconThemeArchive.read(downloaded.bytes);
  if (!archive.ok) return yield* refused(archive.error);
  const listed = yield* requireValue(
    IconThemeCompiler.contributions(archive.files),
  );
  const pathOf = (contribution: string) => {
    const found = listed.themes.find((theme) => theme.id === contribution);
    return found ? IconThemeCompiler.themePath(found) : null;
  };
  const dark = pathOf(source.dark);
  const light = source.light === undefined ? undefined : pathOf(source.light);
  if (!dark || light === null)
    return yield* refused(
      `The ${source.name} extension no longer contains the expected icon themes.`,
    );
  const compiled = yield* requireValue(
    IconThemeCompiler.compile(archive.files, {
      dark,
      ...(light ? { light } : {}),
    }),
  );
  yield* io("install built-in icon set", () =>
    IconThemeFiles.write(directory, compiled),
  ).pipe(Effect.uninterruptible);
  return directory;
});

const installing = Effect.runSync(
  Cache.make({
    lookup: install,
    capacity: Object.keys(sources).length,
    timeToLive: 0,
  }),
);

/**
 * The directory holding a built-in set, or why it is unavailable. `install: false` only looks;
 * `install: true` downloads a set that is not on the server yet.
 */
const directoryEffect = Effect.fn("Appearance.builtInDirectory")(function* (
  id: ThemedBuiltIn,
  options: { install: boolean },
): Effect.fn.Return<
  CompileResult<string> | { ok: false; error: null },
  DriveFailure
> {
  const source = sources[id];
  if (source.kind === "bundled") {
    const root = yield* bundledDirectory();
    return root
      ? { ok: true, value: path.join(root, id) }
      : {
          ok: false,
          error:
            "The bundled Material icons are missing from this Nimbus build. Rebuild Nimbus with `bun run build`. Files show Nimbus's own icons meanwhile.",
        };
  }
  const target = path.join(downloadedRoot(), `${id}-${source.version}`);
  if (existsSync(target)) return { ok: true, value: target };
  if (!options.install) return { ok: false, error: null };
  return yield* Cache.get(installing, id).pipe(
    Effect.map((value) => ({ ok: true, value }) as const),
    Effect.catchTags({
      DriveRefusal: ({ message }) =>
        Effect.succeed({ ok: false, error: message } as const),
    }),
  );
});

export const BuiltInIconThemeSources = {
  directoryEffect,
  directory: (...args: Parameters<typeof directoryEffect>) =>
    directoryEffect(...args).pipe(
      Effect.mapError((error) => error.cause),
      Effect.runPromise,
    ),
  buildBundled,
} as const;
