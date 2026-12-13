import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BuildInfo } from "../updates/build-info";
import type { ReleaseManifest } from "../updates/release-manifest";
import type { TrustRoot } from "../updates/release-signature";
import type { UpdateSource } from "../updates/update-source";

export class UpdateRefusal extends Schema.TaggedError<UpdateRefusal>()(
  "UpdateRefusal",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class UpdateFailure extends Schema.TaggedError<UpdateFailure>()(
  "UpdateFailure",
  {
    cause: Schema.Defect(),
  },
) {}

export const BUILT_IN = "built-in";

/**
 * The supervisor's side of updates (see docs/updates.md): which release to start, checking the
 * update source, installing what it offers through the installer process, and keeping the state
 * of what ran. It never runs release code itself; the supervisor hands over to what it installs.
 */
export type UpdateStatus = {
  /** The release servers run now: an installed one by name, or the image's built-in one. */
  running: { name: string; sequence: number | null; commit: string | null };
  channel: string | null;
  source:
    | { kind: "off"; reason: string }
    | { kind: "url"; url: string; origin: string };
  /** Why nothing can install or roll back now, such as an image that trusts no key. */
  unavailable: string | null;
  lastCheck: ReleaseState["lastCheck"];
  /** What the last check found, if anything newer. */
  available: {
    kind: "offer" | "needs-newer-image";
    build: ReleaseManifest["build"];
    notes: ReleaseManifest["notes"];
    message: string;
  } | null;
  /** The release a rollback returns to, if any. */
  previous: string | null;
  /** When updates are looked for and installed on their own. */
  schedule: UpdateSchedule;
};

export type InstallRequest = {
  releases: string;
  source: string;
  manifest: string;
  signature: string;
};

export type UpdateSettings = {
  releases: string;
  /** Who owns the store and every installed release: root, or this user when all is one. */
  storeOwner: number;
  /**
   * Why the store cannot be trusted (its layout was refused), or null: then nothing is read from
   * it, neither the state nor any release, and only the built-in release runs.
   */
  untrusted?: string | null;
  /**
   * Why in-app updates are off for this installation whatever else holds, such as every process
   * running as one user (Users); null when they are not. Installed releases still start.
   */
  disabled: string | null;
  builtIn: { root: string; build: BuildInfo | null };
  source: UpdateSource;
  trust: { ok: true; value: TrustRoot } | { ok: false; message: string };
  supervisorProtocol: number;
  log: (line: string) => void;
  now?: () => Date;
};

export type ManifestFiles = {
  manifest: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
};

export type FetchManifestEffect = (
  source: Extract<UpdateSource, { kind: "url" }>,
) => Effect.Effect<ManifestFiles, UpdateRefusal>;

export type RunInstallerEffect = (
  request: InstallRequest,
) => Effect.Effect<string, UpdateRefusal>;

export type SignedRelease = ManifestFiles & {
  trust: TrustRoot;
  builtInRoot: string;
  supervisorProtocol: number;
};

export type StageRelease = SignedRelease & {
  staging: string;
  source: Extract<UpdateSource, { kind: "url" }>;
};

export type PublishRelease = SignedRelease & {
  staging: string;
  releases: string;
  owner: number;
};

export const ScheduleSchema = Schema.Struct({
  mode: Schema.Literals(["off", "notify", "install"]),
  hour: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
});
export type UpdateSchedule = typeof ScheduleSchema.Type;
export const standardSchedule: UpdateSchedule = { mode: "notify", hour: 4 };

export const ReleaseState = Schema.Struct({
  current: Schema.NullOr(Schema.String),
  previous: Schema.NullOr(Schema.String),
  /** A restart may have applied migrations before the release took over. */
  pending: Schema.NullOr(Schema.String),
  /** Highest sequence run for each repository and channel. */
  watermarks: Schema.Record(
    Schema.String,
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  lastCheck: Schema.NullOr(
    Schema.Struct({ at: Schema.String, outcome: Schema.String }),
  ),
  schedule: ScheduleSchema.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(standardSchedule)),
  ),
  lastAutomatic: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
});
export type ReleaseState = typeof ReleaseState.Type;

export const UpdateAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("check") }),
  Schema.Struct({ action: Schema.Literals(["install", "rollback"]) }),
  Schema.Struct({
    action: Schema.Literal("schedule"),
    ...ScheduleSchema.fields,
  }),
]);
export const decodeUpdateAction = Schema.decodeUnknownEffect(UpdateAction, {
  onExcessProperty: "error",
});
