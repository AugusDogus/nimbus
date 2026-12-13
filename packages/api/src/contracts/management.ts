import * as Schema from "effect/Schema";
import { z } from "zod";
import { permissionSchema, subjectSchema } from "../drive-store";
import { acknowledgementSchema } from "./home-container-sharing";

const path = Schema.Struct({ path: Schema.String });
export const pathInput = Schema.toStandardSchemaV1(path);

export const grantInput = z.object({
  path: z.string(),
  subject: subjectSchema,
  permission: permissionSchema,
  acknowledgeAllHomeFolders: acknowledgementSchema,
});
export type GrantInput = z.infer<typeof grantInput>;

export const revokeInput = Schema.toStandardSchemaV1(
  Schema.Struct({ ...path.fields, id: Schema.String }),
);

export const SaveGroup = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  memberIds: Schema.Array(Schema.String).check(Schema.isMaxLength(1000)),
});
export type SaveGroup = typeof SaveGroup.Type;
export const saveGroupInput = Schema.toStandardSchemaV1(SaveGroup);
export const removeGroupInput = Schema.toStandardSchemaV1(
  Schema.Struct({ id: Schema.String }),
);

const trashId = Schema.String.check(Schema.isUUID());
export const trashItemInput = Schema.toStandardSchemaV1(
  Schema.Struct({ id: trashId }),
);
export const emptyTrashInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ids: Schema.Array(trashId).check(Schema.isMaxLength(5_000)),
  }),
);
