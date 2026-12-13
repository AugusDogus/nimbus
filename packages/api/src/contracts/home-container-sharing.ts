import { z } from "zod";
import * as Schema from "effect/Schema";

export const sharingKinds = ["grant", "link", "uploadLink"] as const;
const SharingKind = Schema.Literals(sharingKinds);
export type SharingKind = typeof SharingKind.Type;

const covered = {
  homes: Schema.Natural,
  container: Schema.String,
  relation: Schema.Literals(["is", "above"]),
};
const CoveredHomes = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("refused"), ...covered }),
  Schema.Struct({ kind: Schema.Literal("warn"), ...covered }),
]);
export const HomesExposure = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  CoveredHomes,
]);
export type HomesExposure = typeof HomesExposure.Type;

export class HomesExposureRefusal extends Schema.TaggedError<HomesExposureRefusal>()(
  "HomesExposureRefusal",
  { exposure: CoveredHomes, message: Schema.String },
) {}

export const change = Schema.toStandardSchemaV1(
  Schema.Struct({ allowed: Schema.Boolean }),
);
export const remove = Schema.toStandardSchemaV1(
  Schema.Struct({ kind: SharingKind, id: Schema.NonEmptyString }),
);

/** Pass true to share a path that covers every home folder, once that is allowed. */
export const acknowledgementSchema = z
  .boolean()
  .optional()
  .describe(
    "Set to true only after the user confirmed that sharing this folder gives access to every user's home folder. Needed when an administrator allowed sharing the home folders container and the path is that folder or one above it; otherwise leave it out.",
  );
