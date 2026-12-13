import * as Effect from "effect/Effect";
import type {
  PublishRelease,
  StageRelease,
  UpdateRefusal,
} from "../contracts/updates";
import {
  stageReleaseEffect,
  publishReleaseEffect,
} from "../implementation/release-installer";

export { stageReleaseEffect, publishReleaseEffect };

export type InstallError = { kind: "install-failed"; message: string };

const failed = (message: string): { ok: false; error: InstallError } => ({
  ok: false,
  error: { kind: "install-failed", message },
});

const install = (program: Effect.Effect<string, UpdateRefusal>) =>
  Effect.runPromise(
    program.pipe(
      Effect.match({
        onSuccess: (name) => ({ ok: true, name }) as const,
        onFailure: ({ message }) => failed(message),
      }),
    ),
  );

/**
 * Stage the release `manifest` describes, which `signature` signs (see docs/updates.md): the
 * installer's part, run as the update user, which alone touches the network and the bundle's
 * bytes. Downloads the bundle into `staging`, compares its size and SHA-256, unpacks it into
 * `<staging>/release` and checks that tree. Nothing it leaves is trusted: root copies and checks
 * it again before anything of it can run (`publishRelease`).
 */
export const stageRelease = (request: StageRelease) =>
  install(stageReleaseEffect(request));

/**
 * Publish a staged release: root's part, once the installer exited and no process of the update
 * user (`owner`) is left. Copies `<staging>/release` into a folder of its own under `releases`
 * (ReleaseCopy), checks that copy against the signed manifest, links the image's native
 * packages, writes the manifest and signature root verified itself, and only then renames it
 * into place. Every failure removes what it wrote; `releases` and its state are unchanged.
 */
export const publishRelease = (request: PublishRelease) =>
  install(publishReleaseEffect(request));
