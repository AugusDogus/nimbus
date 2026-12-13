import {
  intact,
  pruneReleases,
  verifyInstalled,
} from "../implementation/release-verification";
import { ReleaseFiles } from "./release-files";
import { answer, runPrune } from "./update-runtime";

export {
  MANIFEST_FILE,
  SIGNATURE_FILE,
  type ReleaseState,
} from "./release-files";

export const ReleaseStore = {
  ...ReleaseFiles,
  verified: (...args: Parameters<typeof verifyInstalled>) =>
    answer(
      verifyInstalled(...args),
      (verified) => ({ ok: true, ...verified }) as const,
    ),
  intact: (...args: Parameters<typeof intact>) =>
    answer(intact(...args), () => ({ ok: true }) as const),
  prune: (...args: Parameters<typeof pruneReleases>) =>
    runPrune(pruneReleases(...args)),
} as const;
