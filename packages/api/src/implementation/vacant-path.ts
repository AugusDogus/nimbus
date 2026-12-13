import * as Effect from "effect/Effect";
import type { SafePath } from "../contracts/drive";
import type { DriveStore } from "../drive-store";
import { Drive, io } from "./drive";

export type VacantClaim = { kind: "claimed" } | { kind: "occupied" };

export const claim = Effect.fn("VacantPath.claim")(function* (
  store: Pick<DriveStore, "claimVacant" | "caseVariants" | "hasRecordsNear">,
  target: SafePath,
) {
  const drive = yield* Drive;
  if (yield* drive.stat(target.absolute)) return { kind: "occupied" } as const;
  const nearby = yield* io("check for abandoned drive records", () =>
    store.hasRecordsNear(target.relative),
  );
  if (nearby) {
    // external: A spelling with content of its own on case-sensitive storage keeps its records.
    const root = target.absolute.slice(
      0,
      target.absolute.length - target.relative.length,
    );
    const variants = yield* io("list alternate path spellings", () =>
      store.caseVariants(target.relative),
    );
    for (const variant of variants)
      if (!(yield* drive.stat(drive.join(root, variant))))
        yield* io("claim vacant spelling", () => store.claimVacant(variant));
    yield* io("claim vacant path", () => store.claimVacant(target.relative));
  }
  return { kind: "claimed" } as const;
}, Effect.uninterruptible);
