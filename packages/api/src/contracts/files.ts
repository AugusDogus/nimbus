import * as Schema from "effect/Schema";
import { z } from "zod";
import { fileNameSchema } from "../file-name";
import { transferReceiptSchema } from "./transfers";

export const pathInput = Schema.toStandardSchemaV1(
  Schema.Struct({ path: Schema.String }),
);
export const watchInput = Schema.toStandardSchemaV1(
  Schema.Struct({ path: Schema.optional(Schema.String) }),
);
export const folderInput = z.object({
  path: z.string().optional(),
  name: fileNameSchema,
});
export const renameInput = z.object({
  path: z.string(),
  newName: fileNameSchema,
});
const transferId = z.uuid();
export const cancelInput = z.object({ transfer: transferId });

/** Receipts one undo request may carry. Clients send more in several requests. */
export const UNDO_BATCH = 500;
export const undoInput = z.object({
  receipts: z.array(transferReceiptSchema).min(1).max(UNDO_BATCH),
});

export const transferInput = z.object({
  sourcePath: z.string(),
  destinationPath: z.string(),
  /** Defaults to the current file or folder name. */
  name: fileNameSchema.optional(),
  /** A clash either stops the transfer or picks the first available numbered name. */
  clash: z.enum(["refuse", "keep-both"]).optional(),
  /** The client chooses one cancellation id for all items in a transfer. */
  transfer: transferId.optional(),
});

export type TransferInput = z.infer<typeof transferInput>;
