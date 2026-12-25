import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import {
  BUILT_IN,
  UpdateRefusal,
  type FetchManifestEffect,
  type ManifestFiles,
  type RunInstallerEffect,
  type UpdateSettings,
  type UpdateStatus,
} from "../contracts/updates";
import {
  ReleaseManifest,
  MAX_MANIFEST_BYTES,
} from "../updates/release-manifest";
import {
  MAX_SIGNATURE_BYTES,
  type TrustRoot,
} from "../updates/release-signature";
import { UpdateOffer, type ReleaseIdentity } from "../updates/update-offer";
import type { UpdateSchedule } from "../updates/update-schedule";
import type { UpdateSource } from "../updates/update-source";
import { makeUpdateState } from "./update-state";
import {
  imageFor,
  intact,
  verifyInstalled,
  verifyManifest,
  pruneReleases,
} from "./release-verification";

type Offer = { release: ReleaseManifest; files: ManifestFiles };

const inspect = Effect.fn("Updater.inspect")(function* (
  settings: UpdateSettings,
  fetchManifest: FetchManifestEffect,
  source: Extract<UpdateSource, { kind: "url" }>,
  trust: TrustRoot,
  identity: ReleaseIdentity,
  highestNotReinstallable: () => number,
) {
  const files = yield* fetchManifest(source);
  if (
    files.manifest.byteLength > MAX_MANIFEST_BYTES ||
    files.signature.byteLength > MAX_SIGNATURE_BYTES
  )
    return yield* new UpdateRefusal({
      message:
        "The update source sent a manifest or signature larger than any release has, so it was not read.",
    });
  const manifest = yield* verifyManifest(trust, files);
  const { abi } = yield* imageFor(
    settings.builtIn.root,
    settings.supervisorProtocol,
    manifest,
  );
  const offer = UpdateOffer.decide({
    manifest,
    identity,
    highestRun: highestNotReinstallable(),
    image: abi,
  });
  return { offer, files };
});

export const updater = Effect.fn("Updater.make")(function* (
  settings: UpdateSettings,
  fetchManifest: FetchManifestEffect,
  runInstaller: RunInstallerEffect,
) {
  const {
    builtIn,
    disabled,
    releases,
    source,
    trust,
    untrusted,
    supervisorProtocol,
    storeOwner,
    log,
    now,
  } = settings;
  const state = yield* makeUpdateState(settings);
  const builtInSequence = builtIn.build?.sequence ?? 0;
  const identity = builtIn.build;
  const known = new Map<string, ReleaseManifest>();
  let offered: Offer | null = null;
  let available: UpdateStatus["available"] = null;
  const unavailable = disabled
    ? disabled
    : !trust.ok
      ? trust.message
      : trust.value.keys.size === 0
        ? "This image trusts no release key (apps/web/release-keys.json lists none), so it installs no update. Use an image built with a release key."
        : !identity
          ? "This image has no build metadata (build-info.json), so it does not know its channel. Use an image built by CI."
          : null;
  const blocked = () => unavailable ?? state.blocked();

  const resolve = Effect.fn("Updater.resolve")(function* (name: string) {
    if (untrusted) return yield* new UpdateRefusal({ message: untrusted });
    if (!trust.ok) return yield* new UpdateRefusal({ message: trust.message });
    if (!identity)
      return yield* new UpdateRefusal({
        message:
          "this image has no build metadata, so it does not know which releases are its own",
      });
    const verified = yield* verifyInstalled(releases, name, trust.value);
    const { manifest, root } = verified;
    const other = UpdateOffer.sameIdentity(manifest, identity);
    if (other !== null)
      return yield* new UpdateRefusal({
        message: `release ${name} is not this image's: ${other}`,
      });
    const { abi, locations } = yield* imageFor(
      builtIn.root,
      supervisorProtocol,
      manifest,
    );
    const missing = UpdateOffer.missing(manifest.requires, abi);
    if (missing.length)
      return yield* new UpdateRefusal({
        message: `release ${name} needs ${missing.join("; ")}`,
      });
    yield* intact(root, manifest, locations, storeOwner);
    known.set(name, manifest);
    return verified;
  });

  const status = (): UpdateStatus => {
    const current = state.get();
    const running = current.current;
    const build = running ? known.get(running)?.build : builtIn.build;
    return {
      running: {
        name: running || BUILT_IN,
        sequence: build?.sequence ?? null,
        commit: build?.commit ?? null,
      },
      channel: builtIn.build?.channel ?? null,
      source:
        source.kind === "off"
          ? source
          : { kind: "url", url: source.base.href, origin: source.origin },
      unavailable: blocked(),
      lastCheck: current.lastCheck,
      available,
      previous: current.previous,
      schedule: current.schedule,
    };
  };

  const startRelease = Effect.fn("Updater.startRelease")(function* () {
    if (state.problem) return null;
    const { pending } = state.get();
    if (pending !== null) {
      const target = yield* Effect.result(resolve(pending));
      if (
        Result.isSuccess(target) &&
        target.success.manifest.build.sequence > builtInSequence
      ) {
        log(
          `starting ${pending}, which the supervisor was switching to when it stopped`,
        );
        return { name: pending, root: target.success.root };
      }
      log(
        `not starting ${pending}, which the supervisor was switching to: ${Result.isSuccess(target) ? "the image's own release is as new" : target.failure.message}`,
      );
    }
    const { current } = state.get();
    if (current === null) return null;
    const chosen = yield* Effect.result(resolve(current));
    if (Result.isFailure(chosen)) {
      log(
        `starting the image's built-in release instead of ${current}: ${chosen.failure.message}`,
      );
      return null;
    }
    if (chosen.success.manifest.build.sequence <= builtInSequence) {
      log(
        `starting the image's built-in release (build ${builtInSequence}): it is as new as or newer than ${current}`,
      );
      yield* Effect.ignore(
        state.save((latest) => ({
          ...latest,
          current: null,
          previous: latest.current,
        })),
      );
      return null;
    }
    return { name: current, root: chosen.success.root };
  });

  const check = Effect.fn("Updater.check")(function* () {
    if (unavailable) return yield* new UpdateRefusal({ message: unavailable });
    if (source.kind === "off")
      return yield* new UpdateRefusal({ message: source.reason });
    if (!trust.ok || !identity)
      return yield* new UpdateRefusal({ message: "Updates are unavailable." });
    const at = now
      ? now().toISOString()
      : DateTime.formatIso(yield* DateTime.now);
    const record = (outcome: string) =>
      state.problem
        ? Effect.void
        : Effect.ignore(
            state.save((current) => ({
              ...current,
              lastCheck: { at, outcome },
            })),
          );
    const { offer, files } = yield* inspect(
      settings,
      fetchManifest,
      source,
      trust.value,
      identity,
      state.highestNotReinstallable,
    ).pipe(Effect.tapError(({ message }) => record(message)));
    const message = UpdateOffer.describe(offer);
    const { manifest } = offer;
    offered = offer.kind === "offer" ? { release: manifest, files } : null;
    available =
      offer.kind === "offer" || offer.kind === "needs-newer-image"
        ? {
            kind: offer.kind,
            build: manifest.build,
            notes: manifest.notes,
            message,
          }
        : null;
    yield* record(message);
    return status();
  });

  const install = Effect.fn("Updater.install")(function* () {
    const off = blocked();
    if (off) return yield* new UpdateRefusal({ message: off });
    if (source.kind === "off")
      return yield* new UpdateRefusal({ message: source.reason });
    if (!offered)
      return yield* new UpdateRefusal({
        message:
          available?.kind === "needs-newer-image"
            ? available.message
            : "There is no update to install: check for updates first.",
      });
    const { release, files } = offered;
    log(
      `installing build ${release.build.sequence} (${release.build.commit.slice(0, 12)})`,
    );
    const name = yield* runInstaller({
      releases,
      source: source.base.href,
      manifest: Base64.encode(files.manifest),
      signature: Base64.encode(files.signature),
    });
    yield* state.reserve(release.build.sequence);
    known.set(name, release);
    return name;
  }, Effect.uninterruptible);

  const ran = Effect.fn("Updater.ran")(function* (name: string | null) {
    const sequence =
      name === null ? builtInSequence : (known.get(name)?.build.sequence ?? 0);
    state.started(sequence);
    const caughtUp =
      offered &&
      name !== null &&
      ReleaseManifest.releaseName(offered.release) === name
        ? offered.release.build
        : null;
    if (caughtUp) {
      offered = null;
      available = null;
    }
    yield* state.record((current) =>
      current.current === name && current.pending !== name
        ? current
        : {
            ...state.raised(current, sequence),
            current: name,
            lastCheck:
              caughtUp && current.lastCheck
                ? {
                    at: current.lastCheck.at,
                    outcome: `Nimbus is up to date: build ${caughtUp.sequence} (${caughtUp.commit.slice(0, 12)}), the newest that check found, runs now.`,
                  }
                : current.lastCheck,
            previous:
              current.current === name
                ? current.previous
                : (current.current ?? BUILT_IN),
            pending: current.pending === name ? null : current.pending,
          },
    );
  });

  const prune = Effect.fn("Updater.prune")(function* (
    running: readonly string[],
  ) {
    if (!trust.ok || untrusted) return;
    const { current, previous } = state.get();
    const keep = new Set(running);
    if (current) keep.add(current);
    if (previous) keep.add(previous);
    const removed = yield* pruneReleases(releases, keep, trust.value);
    for (const name of removed) log(`removed ${name} from ${releases}`);
  });

  return {
    status,
    blocked,
    resolve,
    startRelease,
    check,
    install,
    ran,
    prune,
    rollbackTarget: state.rollbackTarget,
    recordFloor: state.recordFloor,
    setSchedule: Effect.fn("Updater.setSchedule")((schedule: UpdateSchedule) =>
      state.save((current) => ({ ...current, schedule })),
    ),
    markAutomatic: Effect.fn("Updater.markAutomatic")((day: string) =>
      state.save((current) => ({ ...current, lastAutomatic: day })),
    ),
    scheduling: () => ({
      schedule: state.get().schedule,
      lastCheckAt: state.get().lastCheck?.at ?? null,
      lastAutomatic: state.get().lastAutomatic,
      offered: offered !== null,
    }),
    markPending: Effect.fn("Updater.markPending")((name: string) =>
      state.save((current) => ({ ...current, pending: name })),
    ),
    clearPending: Effect.fn("Updater.clearPending")((name: string) =>
      state.save((current) =>
        current.pending === name ? { ...current, pending: null } : current,
      ),
    ),
  };
});
