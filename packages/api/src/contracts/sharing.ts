import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { shareModeSchema } from "../drive-store";

export const path = Schema.toStandardSchemaV1(
  Schema.Struct({ path: Schema.String }),
);
const id = Schema.String.check(Schema.isUUID());
export const revoke = Schema.toStandardSchemaV1(Schema.Struct({ id }));

const password = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(128)),
);
const create = {
  path: Schema.String,
  password: Schema.optional(password),
  acknowledgeAllHomeFolders: Schema.optional(Schema.Boolean),
};
const edit = {
  id,
  password: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("keep") }),
    Schema.Struct({ kind: Schema.Literal("set"), value: password }),
    Schema.Struct({ kind: Schema.Literal("remove") }),
  ]),
};

const expiresAt = Schema.NullOr(Schema.Int);
const limit = (max: number) =>
  Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: max })),
  );
const maxDownloads = limit(1_000_000);
const mode = Schema.Literals(shareModeSchema.options);
const linkSettings = {
  password: create.password,
  acknowledgeAllHomeFolders: create.acknowledgeAllHomeFolders,
  expiresAt,
  maxDownloads: maxDownloads.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  mode: mode.pipe(Schema.withDecodingDefault(Effect.succeed("download"))),
};
export const createShare = Schema.toStandardSchemaV1(
  Schema.Struct({ path: create.path, ...linkSettings }),
);
/** Most items one link is created for at once, as a selection rarely holds more. */
export const maxLinkItems = 1_000;
/** One public link to several items; see `Sharing.createForItems`. */
export const createItemsShare = Schema.toStandardSchemaV1(
  Schema.Struct({
    paths: Schema.NonEmptyArray(Schema.String).check(
      Schema.isMaxLength(maxLinkItems),
    ),
    ...linkSettings,
  }),
);
export const updateShare = Schema.toStandardSchemaV1(
  Schema.Struct({ ...edit, expiresAt, maxDownloads, mode }),
);

/** Largest single upload when the owner sets no lower limit (1 TiB). */
export const fileRequestMaxBytes = 2 ** 40;
export const fileRequestLimitsSchema = Schema.Struct({
  expiresAt,
  note: Schema.NullOr(Schema.Trim.check(Schema.isMaxLength(1000))),
  maxFileBytes: limit(fileRequestMaxBytes),
  maxFiles: limit(100_000),
  maxTotalBytes: limit(2 ** 50),
});
export const StoredFileRequest = Schema.Struct({
  id: Schema.String,
  token: Schema.String,
  path: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.Int,
  passwordHash: Schema.NullOr(Schema.String),
  ...fileRequestLimitsSchema.fields,
});
export const createRequest = Schema.toStandardSchemaV1(
  Schema.Struct({ ...create, ...fileRequestLimitsSchema.fields }),
);
export const updateRequest = Schema.toStandardSchemaV1(
  Schema.Struct({ ...edit, ...fileRequestLimitsSchema.fields }),
);
