import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Where search by meaning finds what scripts/semantic-assets.sh built and fetched: the folder in
 * `NIMBUS_SEMANTIC_DIR` (the Docker image sets it), else the user's cache folder, where
 * development servers and tests find it after running the script once. Without it, search inside
 * files matches words only.
 */
function dir() {
  const configured = process.env.NIMBUS_SEMANTIC_DIR?.trim() ?? "";
  if (configured !== "") return path.resolve(configured);
  const cache =
    process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), ".cache");
  return path.join(cache, "nimbus", "semantic");
}

/** Whether this CPU runs the x86-64-v3 build: x86-64 with AVX2 and FMA. */
function hasAvx2(cpuinfo: string) {
  const flags = /^flags\s*:(.*)$/m.exec(cpuinfo)?.[1]?.split(/\s+/) ?? [];
  return flags.includes("avx2") && flags.includes("fma");
}

const readCpuinfo = () => {
  try {
    return readFileSync("/proc/cpuinfo", "utf8");
  } catch {
    return "";
  }
};

/**
 * The sqlite-vec extension to load on this CPU from the folder `from`: the AVX2 build where the
 * CPU has AVX2 and FMA (loading it elsewhere would stop the process at its first scan), else
 * the portable one; null when neither was built.
 */
function sqliteVec(
  from = dir(),
  cpu: { arch: string; cpuinfo: () => string } = {
    arch: process.arch,
    cpuinfo: readCpuinfo,
  },
) {
  const fast = path.join(from, "sqlite-vec", "x86-64-v3", "vec0.so");
  if (cpu.arch === "x64" && existsSync(fast) && hasAvx2(cpu.cpuinfo()))
    return fast;
  const portable = path.join(from, "sqlite-vec", "portable", "vec0.so");
  return existsSync(portable) ? portable : null;
}

/** The embedding model the script fetched: its files, and the id it records for its vectors. */
export type ModelFiles = { onnx: string; vocab: string; id: string };

/** The model in the folder `from`, or null when it was not fetched (or its record is unreadable). */
function model(from = dir()): ModelFiles | null {
  const folder = path.join(from, "model");
  const onnx = path.join(folder, "model.onnx");
  const vocab = path.join(folder, "vocab.txt");
  if (!existsSync(onnx) || !existsSync(vocab)) return null;
  try {
    const record: unknown = JSON.parse(
      readFileSync(path.join(folder, "model.json"), "utf8"),
    );
    const id =
      typeof record === "object" && record !== null && "id" in record
        ? record.id
        : null;
    return typeof id === "string" && id !== "" ? { onnx, vocab, id } : null;
  } catch {
    return null;
  }
}

export const SemanticAssets = { dir, sqliteVec, model } as const;
