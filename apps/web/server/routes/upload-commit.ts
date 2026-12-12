import { z } from "zod";
import { fileNameSchema } from "@nimbus/api/file-name";
import { runDrive } from "@nimbus/api/drive-runtime";
import { uploads, type PublishResult } from "@/server/upload-publish";

/** What to do when the uploaded name is already taken in its folder. */
export const UploadConflict = z.enum(["keep-both", "replace"]);
export type UploadConflict = z.infer<typeof UploadConflict>;

const folderSchema = z
  .string()
  .default("")
  .refine(
    (folder) =>
      folder === "" ||
      folder
        .split("/")
        .every(
          (segment) =>
            fileNameSchema.safeParse(segment).success &&
            segment === segment.trim(),
        ),
    "Folder uploads must use relative folder names without empty, reserved, or traversal segments.",
  );

/** tus metadata as stored with each upload. Values arrive as strings from the client. */
export const UploadMetadata = z.object({
  filename: fileNameSchema,
  /**
   * The destination folder. The drive root is "", which tus-js-client sends as a key without a
   * value, so it arrives absent.
   */
  targetPath: z.string().default(""),
  /** Folders to recreate under `targetPath`, for folder uploads. */
  folder: folderSchema,
  conflict: UploadConflict.default("keep-both"),
  owner: z.string().min(1),
});
export type UploadMetadata = z.infer<typeof UploadMetadata>;

export const ensureFolders = (...args: Parameters<typeof uploads.folders>) =>
  runDrive(uploads.folders(...args));

export const commitUpload = (
  ...args: Parameters<typeof uploads.commit>
): Promise<PublishResult> => runDrive(uploads.commit(...args));
