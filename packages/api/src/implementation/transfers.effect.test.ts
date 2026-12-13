import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { driveLayer } from "../safe-path";
import { transferLayer } from "../transfer-host";
import { accessFor } from "../access";
import { DriveFailure, DriveRefusal } from "../contracts/drive";
import { PartwayFailure } from "../contracts/transfers";
import { TransferCancel } from "../transfer-cancel";
import {
  ItemIdentity,
  RECEIPT_LIFETIME_MS,
  TransferReceipt,
} from "../transfer-receipt";
import { Drive } from "./drive";
import {
  TransferFiles,
  checkCancelled,
  copyBatch,
  withStaging,
} from "./transfer-files";
import { owned } from "./trash";
import { withReceipt } from "./undo-transfer";
import { claim } from "./vacant-path";

const target = { absolute: "/drive/report", relative: "report" };
const receipt = TransferReceipt.issue(
  {
    operation: "copy",
    actor: "owner",
    from: "source",
    to: "report",
    identity: "id",
  },
  0,
);

it.effect(
  "releases staging on interruption and never publishes the cancelled item",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const complete = yield* Deferred.make<void>();
      const events: string[] = [];
      const files = yield* TransferFiles.pipe(Effect.provide(transferLayer));
      const stage: TransferFiles["Service"]["stage"] = () =>
        Effect.succeed({
          path: "/staging",
          release: Effect.sync(() => {
            events.push("release");
          }),
        });
      const copy: TransferFiles["Service"]["copy"] = (_, path) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(complete)),
          Effect.andThen(
            Effect.sync(() => {
              events.push(path);
            }),
          ),
        );
      const fiber = yield* withStaging(target, (path) =>
        copyBatch([{ from: "report", to: path }], undefined).pipe(
          Effect.andThen(Effect.sync(() => events.push("publish"))),
        ),
      ).pipe(
        Effect.provideService(TransferFiles, { ...files, stage, copy }),
        Effect.provide(driveLayer),
        Effect.forkScoped,
      );
      yield* Deferred.await(started);
      yield* Effect.all(
        [Fiber.interrupt(fiber), Deferred.succeed(complete, undefined)],
        { concurrency: 2 },
      );
      expect(events).toEqual(["/staging", "release"]);
    }),
);

it.effect("remembers cancellation for late requests by the same account", () =>
  Effect.gen(function* () {
    TransferCancel.cancel("owner", "batch");
    const cancelled = yield* TransferCancel.withinEffect(
      "owner",
      "batch",
      checkCancelled,
    ).pipe(Effect.flip);
    expect(cancelled).toMatchObject({ _tag: "TransferCancelled" });
    yield* TransferCancel.withinEffect("reader", "batch", checkCancelled);
    yield* TransferCancel.withinEffect("owner", undefined, checkCancelled);
  }),
);

it.effect(
  "releases an undo claim on refusal and keeps it after a partial change",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      let available = true;
      const store = {
        claimUndo: async (id: string, expiresAt: number) => {
          expect(id).toBe(receipt.id);
          expect(expiresAt).toBe(RECEIPT_LIFETIME_MS);
          events.push("claim");
          const claimed = available;
          available = false;
          return claimed;
        },
        releaseUndo: async (id: string) => {
          expect(id).toBe(receipt.id);
          events.push("release");
          available = true;
        },
      };
      const denied = new DriveRefusal({
        code: "FORBIDDEN",
        message: "permission changed",
      });
      expect(yield* withReceipt(store, receipt, denied).pipe(Effect.flip)).toBe(
        denied,
      );
      const partway = new PartwayFailure({ cause: "journal unavailable" });
      expect(
        yield* withReceipt(store, receipt, partway).pipe(Effect.flip),
      ).toBe(partway);
      const reused = yield* withReceipt(
        store,
        receipt,
        Effect.sync(() => expect.fail("must not repeat the change")),
      );
      expect(reused).toMatchObject({ kind: "kept", reason: "used" });
      expect(events).toEqual(["claim", "release", "claim", "claim"]);
    }),
);

it.effect(
  "hides other accounts' trash items with the same refusal as a missing item",
  () =>
    Effect.gen(function* () {
      const access = accessFor(
        {
          id: "reader",
          name: "Reader",
          email: "reader@example.test",
          role: "user",
          banned: false,
        },
        [],
      );
      const item = {
        id: "trash",
        path: "report",
        deletedBy: "owner",
        deletedAt: 0,
        expiresAt: 1,
      };
      const hidden = yield* owned(
        { getTrash: async () => item },
        access,
        item.id,
      ).pipe(Effect.flip);
      const missing = yield* owned(
        { getTrash: async () => null },
        access,
        item.id,
      ).pipe(Effect.flip);
      expect(hidden).toEqual(missing);
      expect(hidden).toMatchObject({ code: "NOT_FOUND" });
    }),
);

it.effect(
  "does not discard sharing when a case variant cannot be inspected",
  () =>
    Effect.gen(function* () {
      const failure = new DriveFailure({
        operation: "lstat",
        cause: "unavailable",
      });
      const drive = yield* Drive.pipe(Effect.provide(driveLayer));
      const stat: Drive["Service"]["stat"] = (path) =>
        path === target.absolute ? Effect.succeed(null) : failure;
      const result = yield* claim(
        {
          hasRecordsNear: async () => true,
          caseVariants: async () => ["Report"],
          claimVacant: async () =>
            expect.fail(
              "keep records until the spelling is known to be vacant",
            ),
        },
        target,
      ).pipe(Effect.provideService(Drive, { ...drive, stat }), Effect.flip);
      expect(result).toBe(failure);
    }),
);

it.effect(
  "distinguishes a missing receipt target from a failed identity read",
  () =>
    Effect.gen(function* () {
      const missing = yield* ItemIdentity.matchEffect(
        receipt.id,
        receipt.identity,
      );
      expect(missing).toBe("missing");
      const failure = yield* ItemIdentity.matchEffect(
        "\0",
        receipt.identity,
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "DriveFailure",
        operation: "verify transferred item",
      });
    }),
);

it.effect(
  "gives back uncommitted undo receipts and consumes successful ones",
  () =>
    Effect.gen(function* () {
      const releases: string[] = [];
      const store = {
        claimUndo: async () => true,
        releaseUndo: async (id: string) => {
          releases.push(id);
        },
      };
      yield* withReceipt(
        store,
        receipt,
        Effect.succeed({
          kind: "kept",
          receipt,
          reason: "changed",
          message: "Changed",
        }),
      );
      expect(releases).toEqual([receipt.id]);
      yield* withReceipt(
        store,
        receipt,
        Effect.succeed({ kind: "undone", receipt }),
      );
      expect(releases).toEqual([receipt.id]);
    }),
);
