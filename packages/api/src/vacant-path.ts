import * as Effect from "effect/Effect";
import { driveLayer } from "./safe-path";
import * as Vacant from "./implementation/vacant-path";

export type { VacantClaim } from "./implementation/vacant-path";

// external: SMB or shell deletions leave sharing records that a new item must never inherit.
const claimEffect = (...args: Parameters<typeof Vacant.claim>) =>
  Vacant.claim(...args).pipe(Effect.provide(driveLayer));

const claim = (...args: Parameters<typeof Vacant.claim>) =>
  claimEffect(...args).pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );

export const VacantPath = { claim, claimEffect } as const;
