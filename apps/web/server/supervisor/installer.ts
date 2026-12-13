/**
 * The installer process (see docs/updates.md): the only process that touches the network for an
 * update and a bundle's bytes. The supervisor runs it as the update user, with no capabilities,
 * an allowlisted environment, the staging folder as its home and working folder, and pipes only.
 * It reads one JSON request on standard input and writes one JSON line with the outcome, which
 * the supervisor treats as data: what it staged is copied and checked again by root before
 * anything of it can run. It trusts only the image's keys, whatever the request says.
 *
 * - `stage`: download the bundle the signed manifest names into `<staging>/release`.
 * - `fetch`: fetch the source's manifest and signature, each within its size, for root to verify.
 * - `clean`: remove what an earlier `stage` left.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  decodeInstallerRequest,
  type InstallerAnswer,
} from "../contracts/supervisor";
import { UpdateRefusal } from "../contracts/updates";
import { stageReleaseEffect } from "../updates/release-installer";
import { TrustRoot } from "../updates/trust-root";
import { UpdateSource } from "../updates/update-source";
import { fetchManifestHereEffect } from "../updates/updater";
import { PROTOCOL_VERSION } from "./protocol";
import { TestSeams } from "./test-seams";

// What it stages is read by root, which has no right to read past a folder's mode: whatever
// UMASK the container sets, staged folders are 755 and files 644 or 755.
process.umask(0o022);

const builtInRoot = path.resolve(import.meta.dir, "../../../..");
const keysFile = TestSeams.fromEnvironment(process.env, builtInRoot).keysFile;
const invalid = "The installer got no valid request.";
const sourceOf = Effect.fn("Installer.source")(function* (name: string) {
  const source = UpdateSource.fromEnvironment(name, null);
  if (!source.ok || source.value.kind !== "url")
    return yield* new UpdateRefusal({
      message: "The installer got no update source to fetch from.",
    });
  return source.value;
});

const run = Effect.fn("Installer.run")(function* () {
  const input = yield* Effect.tryPromise({
    try: () => Bun.stdin.text(),
    catch: (cause) => new UpdateRefusal({ message: invalid, cause }),
  });
  const asked = yield* decodeInstallerRequest(input).pipe(
    Effect.mapError((cause) => new UpdateRefusal({ message: invalid, cause })),
  );
  if (asked.kind === "clean") {
    yield* Effect.tryPromise({
      try: () =>
        rm(path.join(asked.staging, "release"), {
          recursive: true,
          force: true,
        }),
      catch: (cause) =>
        new UpdateRefusal({
          message: "The staged release could not be removed.",
          cause,
        }),
    });
    return { ok: true, name: "" } as const;
  }
  if (asked.kind === "fetch") {
    const from = yield* sourceOf(asked.source);
    const fetched = yield* fetchManifestHereEffect(from);
    return {
      ok: true,
      manifest: Buffer.from(fetched.manifest).toString("base64"),
      signature: Buffer.from(fetched.signature).toString("base64"),
    } as const;
  }
  const trust = yield* Effect.promise(() =>
    TrustRoot.load(builtInRoot, keysFile),
  );
  if (!trust.ok) return yield* new UpdateRefusal({ message: trust.message });
  const source = yield* sourceOf(asked.source);
  const name = yield* stageReleaseEffect({
    staging: asked.staging,
    source,
    manifest: new Uint8Array(Buffer.from(asked.manifest, "base64")),
    signature: new Uint8Array(Buffer.from(asked.signature, "base64")),
    trust: trust.value,
    builtInRoot,
    supervisorProtocol: PROTOCOL_VERSION,
  });
  return { ok: true, name } as const;
});

const outcome: InstallerAnswer = await Effect.runPromise(
  run().pipe(
    Effect.catchTags({
      UpdateRefusal: ({ message }) =>
        Effect.succeed({ ok: false, message } as const),
    }),
  ),
);
console.info(JSON.stringify(outcome));
process.exit(outcome.ok ? 0 : 1);
