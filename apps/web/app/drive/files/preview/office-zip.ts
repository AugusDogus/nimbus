/**
 * The part of JSZip's interface docx-preview reads a package through, over the files
 * OfficePackage already unpacked within its limits. vite.config.ts resolves `jszip` to this
 * module, so previews ship no ZIP reader of their own and inflate nothing twice. Packages are
 * only read: docx-preview's saving and editing are never used.
 */
type Files = Record<string, Uint8Array>;
type Content = "string" | "blob" | "uint8array";

const decoder = new TextDecoder();

const isFiles = (input: unknown): input is Files =>
  typeof input === "object" &&
  input !== null &&
  Object.values(input).every((value) => value instanceof Uint8Array);

function part(bytes: Uint8Array) {
  return {
    async async(type: Content) {
      if (type === "string") return decoder.decode(bytes);
      if (type === "blob") return new Blob([bytes.slice()]);
      return bytes;
    },
  };
}

export type OfficeZip = { files: Record<string, ReturnType<typeof part>> };

export const OfficeZip = {
  async loadAsync(input: unknown): Promise<OfficeZip> {
    if (!isFiles(input))
      throw new Error(
        "OfficeZip reads only the files OfficePackage unpacked, keyed by their paths in the package.",
      );
    return {
      files: Object.fromEntries(
        Object.entries(input).map(([name, bytes]) => [name, part(bytes)]),
      ),
    };
  },
} as const;

export default OfficeZip;
