import { unzipSync } from "fflate";

/**
 * An office document's ZIP package, unpacked within limits. The renderer reads these files
 * through OfficeZip, so it never inflates more than was counted here, however the package's
 * entries claim to be sized.
 */
export type OfficePackage =
  | { type: "ready"; files: Record<string, Uint8Array> }
  | { type: "too-large" }
  | { type: "damaged" };

export type OfficeLimits = { entries: number; unpackedBytes: number };

export const OFFICE_LIMITS: OfficeLimits = {
  entries: 10_000,
  unpackedBytes: 200 * 1024 * 1024,
};

export const OfficePackage = {
  read(bytes: Uint8Array, limits: OfficeLimits = OFFICE_LIMITS): OfficePackage {
    let entries = 0;
    let unpacked = 0;
    // Set inside fflate's filter; a holder keeps the check after it honest for the type checker.
    const state: { refusal: "too-large" | "damaged" | null } = {
      refusal: null,
    };
    try {
      const files = unzipSync(bytes, {
        filter(entry) {
          if (state.refusal !== null) return false;
          entries += 1;
          // fflate copies a stored entry's `size` bytes and inflates into a buffer of
          // `originalSize`, so both count, as they do for theme extensions.
          if (entry.compression === 0 && entry.size !== entry.originalSize)
            state.refusal = "damaged";
          else {
            unpacked += Math.max(entry.size, entry.originalSize);
            if (entries > limits.entries || unpacked > limits.unpackedBytes)
              state.refusal = "too-large";
          }
          return state.refusal === null && !entry.name.endsWith("/");
        },
      });
      if (state.refusal !== null) return { type: state.refusal };
      return { type: "ready", files };
    } catch {
      return { type: "damaged" };
    }
  },
} as const;
