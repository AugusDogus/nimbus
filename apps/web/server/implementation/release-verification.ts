import * as Effect from "effect/Effect";
import {
  UpdateFailure,
  UpdateRefusal,
  type ManifestFiles,
} from "../contracts/updates";
import { ReleaseManifest } from "../updates/release-manifest";
import { ReleaseSignature, type TrustRoot } from "../updates/release-signature";

import { ImageAbi } from "../updates/image-abi";
import {
  ReleaseFiles,
  MANIFEST_FILE,
  SIGNATURE_FILE,
  readPlain,
  releasePath,
  nativeTarget,
  entries,
  remove,
  describe,
} from "../updates/release-files";
import { ReleaseTree } from "../updates/release-tree";

export const verifyManifest = Effect.fn("ReleaseVerification.manifest")(
  function* (trust: TrustRoot, { manifest, signature }: ManifestFiles) {
    const signed = yield* Effect.promise(() =>
      ReleaseSignature.verify(trust, manifest, signature),
    );
    if (!signed.ok)
      return yield* new UpdateRefusal({ message: signed.error.message });
    const parsed = ReleaseManifest.parse(manifest);
    if (!parsed.ok)
      return yield* new UpdateRefusal({ message: parsed.error.message });
    return parsed.value;
  },
);

export const imageFor = Effect.fn("ReleaseVerification.imageFor")(
  (root: string, protocol: number, manifest: ReleaseManifest) =>
    Effect.promise(() =>
      ImageAbi.read(root, protocol, Object.keys(manifest.requires.native)),
    ),
);

export const verifyInstalled = Effect.fn("ReleaseVerification.installed")(
  function* (releases: string, name: string, trust: TrustRoot) {
    const root = releasePath(releases, name);
    const read = (file: string) =>
      Effect.tryPromise({
        try: () => readPlain(releasePath(root, file)),
        catch: (cause) =>
          new UpdateRefusal({
            message: `Release ${name} has no signed manifest (${describe(cause)}).`,
            cause,
          }),
      });
    const manifest = yield* verifyManifest(trust, {
      manifest: yield* read(MANIFEST_FILE),
      signature: yield* read(SIGNATURE_FILE),
    });
    if (ReleaseManifest.releaseName(manifest) !== name)
      return yield* new UpdateRefusal({
        message: `Release ${name} holds the manifest of ${ReleaseManifest.releaseName(manifest)}.`,
      });
    return { root, manifest };
  },
);

export const intact = Effect.fn("ReleaseVerification.intact")(function* (
  root: string,
  manifest: ReleaseManifest,
  natives: ReadonlyMap<string, string>,
  owner: number,
) {
  const name = ReleaseManifest.releaseName(manifest);
  const exclude = new Set([MANIFEST_FILE, SIGNATURE_FILE]);
  for (const native of Object.keys(manifest.requires.native)) {
    const target = yield* Effect.promise(() => nativeTarget(root, native));
    if (target === null || target !== natives.get(native))
      return yield* new UpdateRefusal({
        message: `Release ${name} does not link ${native} to this image's copy, so it was not started.`,
      });
    exclude.add(`apps/web/node_modules/${native}`);
  }
  const tree = yield* Effect.tryPromise({
    try: () => ReleaseTree.digest(root, exclude, { owner }),
    catch: (cause) =>
      new UpdateRefusal({
        message: `Release ${name} cannot be trusted to stay as it was signed (${describe(cause)}), so it was not started.`,
        cause,
      }),
  });
  if (
    tree.sha256 !== manifest.tree.sha256 ||
    tree.entries !== manifest.tree.entries
  )
    return yield* new UpdateRefusal({
      message: `Release ${name} is not the tree its signed manifest describes (${tree.entries} entries, digest ${tree.sha256}, where ${manifest.tree.entries} and ${manifest.tree.sha256} were signed): a file in it was changed, removed or added, so it was not started.`,
    });
});

const KEEP = 3;

export const pruneReleases = Effect.fn("ReleaseVerification.prune")(function* (
  releases: string,
  keep: ReadonlySet<string>,
  trust: TrustRoot,
) {
  const removed: string[] = [];
  const failure = (cause: unknown) => new UpdateFailure({ cause });
  const discard = (name: string) =>
    Effect.tryPromise({
      try: () => remove(releases, name),
      catch: failure,
    });
  const names = yield* Effect.tryPromise({
    try: () => entries(releases),
    catch: failure,
  });
  for (const entry of names) {
    if (
      !/^\.install-[a-z][a-z0-9-]{0,31}-\d+-[0-9a-f]{12}-[\w]{6}$/.test(entry)
    )
      continue;
    yield* discard(entry);
    removed.push(entry);
  }
  const installed = yield* Effect.tryPromise({
    try: () => ReleaseFiles.installed(releases),
    catch: failure,
  });
  const verified: string[] = [];
  for (const name of installed) {
    if (!/^[a-z][a-z0-9-]{0,31}-\d+-[0-9a-f]{12}$/.test(name)) continue;
    if (!(yield* Effect.isSuccess(verifyInstalled(releases, name, trust))))
      continue;
    verified.push(name);
  }
  for (const name of verified.slice(KEEP)) {
    if (keep.has(name)) continue;
    yield* discard(name);
    removed.push(name);
  }
  return removed;
});
