import * as Schema from "effect/Schema";
import type { MutationCredentials } from "../file-mutations";
import { z } from "zod";

/** The seal is authenticated when undo verifies the submitting account. */
export const transferReceiptSchema = z.object({
  id: z.string().min(1).max(100),
  boot: z.string().min(1).max(100),
  operation: z.enum(["move", "copy"]),
  actor: z.string().min(1).max(200),
  from: z.string().max(4096),
  to: z.string().min(1).max(4096),
  identity: z.string().min(1).max(200),
  issuedAt: z.number().int().nonnegative(),
  seal: z.string().regex(/^[\da-f]{64}$/),
});
export type TransferReceipt = z.infer<typeof transferReceiptSchema>;

export type ReceiptRefusal =
  /** Not sealed by this server, or changed since. */
  | "forged"
  /** Sealed for another account. */
  | "other-account"
  /** Issued before the server restarted. */
  | "restarted"
  /** Older than `RECEIPT_LIFETIME_MS`. */
  | "expired";

export const nameTakenMessage =
  "An item with that name already exists. Choose another name.";

export class NameTaken extends Schema.TaggedError<NameTaken>()(
  "NameTaken",
  {},
) {}
export class TransferCancelled extends Schema.TaggedError<TransferCancelled>()(
  "TransferCancelled",
  {},
) {}

/** Disk state may already have changed. An undo claim must survive this failure. */
export class PartwayFailure extends Schema.TaggedError<PartwayFailure>()(
  "PartwayFailure",
  {
    cause: Schema.Defect(),
  },
) {}

export class EmptyTrashFailure extends Schema.TaggedError<EmptyTrashFailure>()(
  "EmptyTrashFailure",
  {
    deleted: Schema.Natural,
    total: Schema.Natural,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** WebDAV clients choose with the Overwrite header. The browser never replaces. */
export type ExistingDestination = "refuse" | "replace";
export type TransferOptions = {
  lockTokens?: MutationCredentials["lockTokens"];
  existing?: ExistingDestination;
  signal?: AbortSignal;
};
/** Depth 0 copies a collection without its contents (RFC 4918, section 9.8.3). */
export type CopyDepth = "0" | "infinity";
export type CopyOptions = TransferOptions & { depth?: CopyDepth };

/** Why undoing a transfer changed nothing for one item. */
export type UndoRefusal =
  | ReceiptRefusal
  /** Something other than the transferred item is where it ended up. */
  | "changed"
  /** Nothing is where it ended up. */
  | "missing"
  /** A move cannot go back: something else now has the item's original name. */
  | "original-taken"
  /** The account may no longer change the item or the folder it came from. */
  | "forbidden"
  /** Undone already: a receipt works once. */
  | "used"
  /** Anything else the move or trash refused, with its own reason. */
  | "refused";

export type UndoOutcome =
  | { kind: "undone"; receipt: TransferReceipt }
  | {
      kind: "kept";
      receipt: TransferReceipt;
      reason: UndoRefusal;
      message: string;
    }
  /** Something unexpected failed partway: the item may or may not be back. */
  | { kind: "unknown"; receipt: TransferReceipt; message: string };
