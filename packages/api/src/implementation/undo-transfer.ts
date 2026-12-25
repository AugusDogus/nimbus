import { TRPCError } from "@trpc/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lookupAccess, type Access } from "../access";
import {
  NameTaken,
  nameTakenMessage,
  PartwayFailure,
  type UndoOutcome,
  type UndoRefusal,
} from "../contracts/transfers";
import { driveError } from "../drive-runtime";
import type { DriveStore } from "../drive-store";
import { withMutation } from "../file-mutations";
import { FilesystemFailure } from "../filesystem-failure";
import { RECEIPT_LIFETIME_MS, TransferReceipt } from "../transfer-receipt";
import { authorize } from "./access";
import { Drive, io, resolve } from "./drive";
import { TransferFiles, basename, parentPath } from "./transfer-files";
import { moveUnlocked } from "./transfers";
import { trashUnlocked } from "./trash";

const quoted = (relative: string) => `“${basename(relative)}”`;
const folderOf = (relative: string) => {
  const parent = parentPath(relative);
  return parent ? quoted(parent) : "the top folder";
};

function keptMessage(
  receipt: TransferReceipt,
  reason: UndoRefusal,
  cause = "",
) {
  const item = quoted(receipt.from);
  const stays =
    receipt.operation === "move"
      ? `${item} stayed in ${folderOf(receipt.to)}`
      : `The copy ${quoted(receipt.to)} was kept`;
  if (reason === "forged" || reason === "other-account")
    return "This undo was not issued to your account, so nothing was changed.";
  if (reason === "expired")
    return `${stays}: it can only be undone for an hour after it happened. Move or delete it yourself.`;
  if (reason === "restarted")
    return `${stays}: Nimbus restarted since, so this change can no longer be undone. ${receipt.operation === "move" ? "Move it back" : "Delete it"} yourself.`;
  if (reason === "used")
    return "This change was already undone, so nothing more was changed.";
  if (reason === "changed")
    return receipt.operation === "move"
      ? `${item} was changed since and stayed in ${folderOf(receipt.to)}.`
      : `The copy ${quoted(receipt.to)} was changed since, so it was kept.`;
  if (reason === "missing")
    return receipt.operation === "move"
      ? `${item} is no longer in ${folderOf(receipt.to)}, so nothing was moved back.`
      : `The copy ${quoted(receipt.to)} is no longer there, so there was nothing to remove.`;
  if (reason === "original-taken")
    return `Something else is now called ${item} in ${folderOf(receipt.from)}, so ${item} stayed in ${folderOf(receipt.to)}.`;
  return `${stays}. ${cause}`;
}

const kept = (
  receipt: TransferReceipt,
  reason: UndoRefusal,
  cause?: string,
): UndoOutcome => ({
  kind: "kept",
  receipt,
  reason,
  message: keptMessage(receipt, reason, cause),
});

const undoClaimed = Effect.fn("UndoTransfer.undoClaimed")(function* (
  store: DriveStore,
  current: Access,
  receipt: TransferReceipt,
  landed: string,
  original: string,
  trashId: string,
) {
  const drive = yield* Drive;
  const files = yield* TransferFiles;
  const at = yield* resolve(landed);
  // external: A moved folder may gain entries, but a copy with new entries must never be trashed.
  const match = yield* files.match(
    at.absolute,
    receipt.identity,
    receipt.operation === "move" ? "entries" : "exact",
  );
  if (match !== "same") return kept(receipt, match);
  if (receipt.operation === "copy")
    yield* trashUnlocked(store, current, at.relative, trashId);
  else {
    yield* authorize(current, original, "write");
    const back = yield* resolve(original);
    const parent = yield* drive.stat(
      drive.join(drive.root(), parentPath(back.relative)),
    );
    if (!parent?.isDirectory())
      return kept(
        receipt,
        "refused",
        `The folder ${folderOf(receipt.from)} it came from no longer exists. Restore or recreate that folder, then move it back yourself.`,
      );
    if (yield* files.stat(back.absolute))
      return kept(receipt, "original-taken");
    yield* moveUnlocked(
      store,
      current,
      at.relative,
      back.relative,
      "refuse",
      trashId,
    );
  }
  return { kind: "undone", receipt } as const;
});

const isPartway = Schema.is(PartwayFailure);

export const withReceipt = Effect.fn("UndoTransfer.withReceipt")(function* <
  E,
  R,
>(
  store: Pick<DriveStore, "claimUndo" | "releaseUndo">,
  receipt: TransferReceipt,
  operation: Effect.Effect<UndoOutcome, E, R>,
) {
  const now = yield* Clock.currentTimeMillis;
  const claimed = yield* io("claim transfer receipt", () =>
    store.claimUndo(receipt.id, receipt.issuedAt + RECEIPT_LIFETIME_MS, now),
  );
  if (!claimed) return kept(receipt, "used");
  return yield* operation.pipe(
    Effect.onExit((exit) => {
      if (
        Exit.isSuccess(exit)
          ? exit.value.kind === "undone"
          : Option.exists(Exit.findErrorOption(exit), isPartway)
      )
        return Effect.void;
      return io("release unused transfer receipt", () =>
        store.releaseUndo(receipt.id),
      );
    }),
  );
}, Effect.uninterruptible);

const claimAndUndo = Effect.fn("UndoTransfer.claimAndUndo")(function* (
  store: DriveStore,
  userId: string,
  receipt: TransferReceipt,
  landed: string,
  original: string,
  trashId: string,
) {
  const current = yield* lookupAccess(store, userId);
  yield* authorize(current, landed, "write");
  return yield* withReceipt(
    store,
    receipt,
    undoClaimed(store, current, receipt, landed, original, trashId),
  );
});

const undo = Effect.fn("UndoTransfer.undo")(function* (
  store: DriveStore,
  access: Access,
  receipt: TransferReceipt,
) {
  const verified = TransferReceipt.verify(
    receipt,
    access.user.id,
    yield* Clock.currentTimeMillis,
  );
  if (!verified.ok) return kept(receipt, verified.reason);
  const files = yield* TransferFiles;
  const drive = yield* Drive;
  const landed = yield* drive.locate(receipt.to);
  const original = yield* drive.locate(receipt.from);
  yield* authorize(access, landed.relative, "write");
  if (receipt.operation === "move")
    yield* authorize(access, original.relative, "write");
  const trashId = yield* files.id;
  return yield* withMutation(
    receipt.operation === "move"
      ? [landed.relative, original.relative]
      : [landed.relative],
    { userId: access.user.id },
    claimAndUndo(
      store,
      access.user.id,
      receipt,
      landed.relative,
      original.relative,
      trashId,
    ),
    { trash: [trashId] },
  );
});

const isNameTaken = Schema.is(NameTaken);
const isApiError = Schema.is(Schema.instanceOf(TRPCError));

const report = Effect.fn("UndoTransfer.report")(function* (
  receipt: TransferReceipt,
  failure: Effect.Error<ReturnType<typeof undo>>,
) {
  if (isNameTaken(failure)) return kept(receipt, "refused", nameTakenMessage);
  const caught = isPartway(failure) ? failure : driveError(failure);
  const refusal = FilesystemFailure.toApiError(caught) ?? caught;
  if (isApiError(refusal)) {
    if (refusal.code === "FORBIDDEN")
      return kept(receipt, "forbidden", refusal.message);
    if (refusal.code === "NOT_FOUND") return kept(receipt, "missing");
    return kept(receipt, "refused", refusal.message);
  }
  yield* Effect.logError(
    `Undoing the ${receipt.operation} of ${receipt.from} to ${receipt.to} failed partway.`,
    refusal,
  );
  return {
    kind: "unknown",
    receipt,
    message: `Something went wrong partway through undoing ${quoted(receipt.from)}, so Nimbus cannot say how it ended. Check ${folderOf(receipt.from)} and ${folderOf(receipt.to)}.`,
  } as const;
});

export const undoTransfer = (
  store: DriveStore,
  access: Access,
  receipt: TransferReceipt,
) =>
  undo(store, access, receipt).pipe(
    Effect.catch((failure) => report(receipt, failure)),
  );
