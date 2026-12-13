import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { TransferInput } from "../contracts/files";
import type { DriveStore } from "../drive-store";
import { numberedName } from "../numbered-name";
import { TransferCancel } from "../transfer-cancel";
import { TransferReceipt } from "../transfer-receipt";
import { authorize } from "./access";
import { Drive, check, existing, resolve } from "./drive";
import { joinPath, requireFolder } from "./folders";
import { TransferFiles, basename, parentPath } from "./transfer-files";
import { copy, move } from "./transfers";
import { undoTransfer } from "./undo-transfer";

export const rename = Effect.fn("Files.rename")(function* (
  store: DriveStore,
  access: Access,
  requested: string,
  newName: string,
) {
  const { relative } = yield* resolve(requested);
  return yield* move(
    store,
    access,
    relative,
    joinPath(parentPath(relative), newName),
  );
});

type Operation = TransferReceipt["operation"];

export const prepare = Effect.fn("Files.prepareTransfer")(function* (
  access: Pick<Access, "can">,
  operation: Operation,
  input: TransferInput,
) {
  const drive = yield* Drive;
  const moving = operation === "move";
  const source = moving
    ? yield* resolve(input.sourcePath)
    : yield* drive.locate(input.sourcePath);
  // external: COPY must authorize the source before resolving the destination or inspecting either path.
  if (!moving) yield* authorize(access, source.relative, "read");
  const destination = moving
    ? yield* resolve(input.destinationPath)
    : yield* drive.locate(input.destinationPath);
  if (moving) yield* authorize(access, source.relative, "write");
  yield* authorize(access, destination.relative, "write");
  const item = yield* existing(source.relative);
  yield* requireFolder(destination.relative);
  const name = input.name ?? basename(source.relative);
  if (moving && joinPath(destination.relative, name) === source.relative)
    return yield* new DriveRefusal({
      code: "BAD_REQUEST",
      message:
        "This item is already in that folder under that name, so nothing was moved. Choose another folder or name.",
    });
  return {
    operation,
    source: source.relative,
    destination: destination.relative,
    name,
    isFile: item.stats.isFile(),
    clash: input.clash ?? (moving ? "refuse" : "keep-both"),
  };
});

type Transfer = Effect.Success<ReturnType<typeof prepare>>;

const freeName = Effect.fn("Files.freeName")(function* ({
  destination,
  name,
  isFile,
  source,
}: Transfer) {
  const files = yield* TransferFiles;
  const dot = isFile ? name.lastIndexOf(".") : -1;
  const [stem, extension] =
    dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const base = `${stem.replace(/ \(\d+\)$/, "") || stem}${extension}`;
  for (let index = 1; index < 1000; index++) {
    const candidate = numberedName(base, index, isFile);
    const target = joinPath(destination, candidate);
    if (target === source) continue;
    const path = yield* resolve(target);
    if (!(yield* files.stat(path.absolute))) return candidate;
  }
  return numberedName(base, 1000, isFile);
});

const reportPartway = Effect.fn("Files.reportPartway")(function* (
  { operation, source, destination }: Transfer,
  target: string,
  cause: unknown,
) {
  yield* Effect.logError(
    `The ${operation} of ${source} to ${target} failed partway.`,
    cause,
  );
  const place =
    destination === "" ? "the top folder" : `“${basename(destination)}”`;
  return {
    kind: "unknown",
    message: `Something went wrong after “${basename(source)}” was ${operation === "move" ? "moved" : "copied"} to ${place}, so part of it may not have carried over. Check ${place}.`,
  } as const;
});

const attempt = Effect.fn("Files.attempt")(function* (
  store: DriveStore,
  access: Access,
  transfer: Transfer,
  target: string,
  signal: AbortSignal | undefined,
) {
  const { operation, source } = transfer;
  const done =
    operation === "move"
      ? yield* move(store, access, source, target, { signal })
      : yield* copy(store, access, source, target, { signal });
  const now = yield* Clock.currentTimeMillis;
  const receipt = yield* check("issue transfer receipt", () =>
    TransferReceipt.issue(
      {
        operation,
        actor: access.user.id,
        from: source,
        to: done.path,
        identity: done.identity,
      },
      now,
    ),
  );
  return {
    kind: "transferred",
    name: basename(done.path),
    path: done.path,
    receipt,
  } as const;
});

const transferInto = Effect.fn("Files.transferInto")(function* (
  store: DriveStore,
  access: Access,
  transfer: Transfer,
  signal: AbortSignal | undefined,
) {
  const { source, destination, isFile } = transfer;
  for (let index = 0; ; index++) {
    if (signal?.aborted) return { kind: "cancelled" } as const;
    const name = numberedName(transfer.name, index, isFile);
    const target = joinPath(destination, name);
    if (target !== source) {
      const result = yield* attempt(
        store,
        access,
        transfer,
        target,
        signal,
      ).pipe(
        Effect.catchTags({
          NameTaken: () => Effect.succeed(null),
          TransferCancelled: () =>
            Effect.succeed({ kind: "cancelled" } as const),
          PartwayFailure: ({ cause }) => reportPartway(transfer, target, cause),
        }),
      );
      if (result) return result;
    }
    if (transfer.clash === "refuse")
      return {
        kind: "clash",
        name,
        suggestion: yield* freeName(transfer),
      } as const;
  }
});

export const transfer = Effect.fn("Files.transfer")(function* (
  store: DriveStore,
  access: Access,
  operation: Operation,
  input: TransferInput,
) {
  const planned = yield* prepare(access, operation, input);
  return yield* TransferCancel.withinEffect(
    access.user.id,
    input.transfer,
    (signal) => transferInto(store, access, planned, signal),
  );
});

export const undo = Effect.fn("Files.undo")(function* (
  store: DriveStore,
  access: Access,
  receipts: readonly TransferReceipt[],
) {
  // external: A folder moved after its children must be restored before them.
  const outcomes = yield* Effect.forEach([...receipts].reverse(), (receipt) =>
    undoTransfer(store, access, receipt),
  );
  return { outcomes: outcomes.reverse() };
});
