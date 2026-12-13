import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import {
  UpdateFailure,
  UpdateRefusal,
  type StageRelease,
  type PublishRelease,
  type SignedRelease,
} from "../contracts/updates";
import { ReleaseDirectory } from "../supervisor/release-directory";
import { BuildInfo } from "../updates/build-info";
import * as Files from "../updates/installer-files";
import { NativeArtifacts } from "../updates/native-artifacts";
import { ReleaseCopy } from "../updates/release-copy";
import { releasePath } from "../updates/release-files";
import { ReleaseTree } from "../updates/release-tree";
import { ReleaseManifest } from "../updates/release-manifest";
import { UpdateOffer } from "../updates/update-offer";
import { UpdateSource } from "../updates/update-source";
import {
  imageFor,
  intact,
  verifyInstalled,
  verifyManifest,
} from "./release-verification";

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

const installIO = <A>(name: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new UpdateRefusal({
        cause,
        message: `Release ${name} was not installed: ${Files.describe(cause)}.`,
      }),
  });

const signedFor = Effect.fn("ReleaseInstaller.signedFor")(function* (
  request: SignedRelease,
) {
  const { trust, builtInRoot, supervisorProtocol } = request;
  const manifest = yield* verifyManifest(trust, request);
  const name = ReleaseManifest.releaseName(manifest);
  const image = yield* Effect.promise(() =>
    BuildInfo.read(releasePath(builtInRoot, "apps/web")),
  );
  if (!image.ok || !image.value)
    return yield* new UpdateRefusal({
      message:
        "This image has no build metadata, so it does not know which releases are its own. Nothing was installed.",
    });
  const other = UpdateOffer.sameIdentity(manifest, image.value);
  if (other !== null)
    return yield* new UpdateRefusal({
      message: `Release ${name} is not this image's: ${other}. Nothing was installed.`,
    });
  const { abi, locations } = yield* imageFor(
    builtInRoot,
    supervisorProtocol,
    manifest,
  );
  const missing = UpdateOffer.missing(manifest.requires, abi);
  if (missing.length)
    return yield* new UpdateRefusal({
      message: `Release ${name} needs ${missing.join("; ")}. Pull ${manifest.requires.image} and recreate the container to get it.`,
    });

  return { manifest, name, locations };
});

const sameTree = Effect.fn("ReleaseInstaller.sameTree")(function* (
  tree: string,
  manifest: ReleaseManifest,
  name: string,
) {
  const binaries = yield* installIO(name, () => NativeArtifacts.find(tree));
  if (binaries.length)
    return yield* new UpdateRefusal({
      message: `The bundle of release ${name} carries native binaries (${binaries.slice(0, 5).join(", ")}${binaries.length > 5 ? ", …" : ""}), which only the image may provide. Nothing was installed.`,
    });
  const digest = yield* installIO(name, () => ReleaseTree.digest(tree));
  if (
    digest.sha256 !== manifest.tree.sha256 ||
    digest.entries !== manifest.tree.entries
  )
    return yield* new UpdateRefusal({
      message: `The bundle of release ${name} unpacks to another tree than its signed manifest describes. Nothing was installed.`,
    });
  const checked = ReleaseDirectory.check(tree);
  if (!checked.ok)
    return yield* new UpdateRefusal({
      message: `The bundle of release ${name} is not a release: ${checked.reason}.`,
    });
  const build = yield* installIO(name, () =>
    BuildInfo.read(releasePath(tree, "apps/web")),
  );
  if (
    !build.ok ||
    !build.value ||
    build.value.commit !== manifest.build.commit ||
    build.value.sequence !== manifest.build.sequence ||
    build.value.channel !== manifest.build.channel
  )
    return yield* new UpdateRefusal({
      message: `The bundle of release ${name} describes another build than its manifest. Nothing was installed.`,
    });
});

export const openBundleDownload = Effect.fn(
  "ReleaseInstaller.openBundleDownload",
)(
  (
    name: string,
    staging: string,
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
  ) =>
    installIO(name, () => Files.openDownload(staging)).pipe(
      Effect.tapError(() =>
        Effect.ignore(installIO(name, () => body.cancel())),
      ),
    ),
);

export const stageReleaseEffect = Effect.fn("ReleaseInstaller.stage")(
  function* (request: StageRelease) {
    const { staging, source } = request;
    const { manifest, name } = yield* signedFor(request);
    const tree = releasePath(staging, "release");
    yield* installIO(name, () => Files.clearTree(tree));
    const fetched = yield* installIO(name, () =>
      UpdateSource.fetch(UpdateSource.url(source, manifest.bundle.file), {
        maxBytes: manifest.bundle.size,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      }),
    );
    if (!fetched.ok)
      return yield* new UpdateRefusal({ message: fetched.error.message });
    const download = yield* openBundleDownload(name, staging, fetched.value);
    const unpack = Effect.fn("ReleaseInstaller.unpack")(function* () {
      const { size, sha256 } = yield* installIO(name, () =>
        Files.writeBundle(download, fetched.value),
      );
      if (size !== manifest.bundle.size || sha256 !== manifest.bundle.sha256)
        return yield* new UpdateRefusal({
          message: `The bundle of release ${name} arrived as ${size} bytes with SHA-256 ${sha256}, not the ${manifest.bundle.size} bytes and ${manifest.bundle.sha256} its signed manifest names: it was cut short or changed. Nothing was installed; check again later.`,
        });
      const unpacked = yield* installIO(name, () =>
        Files.unpack(download, tree),
      );
      if (!unpacked.ok)
        return yield* new UpdateRefusal({
          message: `The bundle of release ${name} could not be unpacked: ${unpacked.error.message}`,
        });
    });
    const exit = yield* Effect.exit(unpack());
    yield* installIO(name, () => download.close());
    yield* exit;
    yield* sameTree(tree, manifest, name);
    return name;
  },
  Effect.uninterruptible,
);

export const clearInstallAttempt = Effect.fn(
  "ReleaseInstaller.clearInstallAttempt",
)((attempt: string) =>
  Effect.tryPromise({
    try: () => Files.clearTree(attempt),
    catch: (cause) => new UpdateFailure({ cause }),
  }).pipe(
    Effect.catchTags({
      UpdateFailure: ({ cause }) =>
        Console.warn(
          `Could not remove temporary release folder ${attempt} (${Files.describe(cause)}). Check its ownership and permissions.`,
        ),
    }),
  ),
);

export const publishReleaseEffect = Effect.fn("ReleaseInstaller.publish")(
  function* (request: PublishRelease) {
    const { staging, releases, owner, trust } = request;
    const { manifest, name, locations } = yield* signedFor(request);
    const target = releasePath(releases, name);
    const alreadyInstalled = Effect.fn("ReleaseInstaller.alreadyInstalled")(
      function* () {
        const existing = yield* Effect.result(
          verifyInstalled(releases, name, trust),
        );
        if (Result.isFailure(existing)) return false;
        const installed = existing.success;
        if (
          !(yield* Effect.promise(() =>
            Files.sameManifest(installed.root, request.manifest),
          ))
        )
          return yield* new UpdateRefusal({
            message: `A different release named ${name} is already installed, from another signed manifest, so this one was not installed and the installed one was left as it is. Check the update source; if it republished this build, remove ${target} and install again.`,
          });
        return yield* Effect.isSuccess(
          intact(
            installed.root,
            installed.manifest,
            locations,
            Files.publisher,
          ),
        );
      },
    );
    if (yield* alreadyInstalled()) return name;

    return yield* Effect.acquireUseRelease(
      installIO(name, () => Files.temporary(releases, name)),
      Effect.fn("ReleaseInstaller.publishCopy")(function* (attempt: string) {
        const copy = releasePath(attempt, "release");
        const copied = yield* installIO(name, () =>
          ReleaseCopy.copy(releasePath(staging, "release"), copy, {
            owner,
            limits: ReleaseCopy.limits,
          }),
        );
        if (!copied.ok)
          return yield* new UpdateRefusal({
            message: `Release ${name} was not installed: ${copied.message}`,
          });
        yield* sameTree(copy, manifest, name);
        const wrong = yield* installIO(name, () =>
          Files.linkNatives(copy, name, locations),
        );
        if (wrong) return yield* new UpdateRefusal({ message: wrong });
        yield* installIO(name, () => Files.writeManifest(copy, request));
        yield* intact(copy, manifest, locations, Files.publisher).pipe(
          Effect.mapError(
            (refusal) =>
              new UpdateRefusal({
                message: `Release ${name} was not installed: ${refusal.message}`,
                cause: refusal,
              }),
          ),
        );
        const published = yield* Effect.result(
          installIO(name, () => Files.publish(copy, target)),
        );
        if (Result.isFailure(published)) {
          if (
            !Files.collision(published.failure.cause) ||
            !(yield* alreadyInstalled())
          )
            return yield* published.failure;
        }
        return name;
      }),
      clearInstallAttempt,
    );
  },
  Effect.uninterruptible,
);
