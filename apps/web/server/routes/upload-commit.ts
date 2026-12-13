import type { Access } from "@nimbus/api/access";
import { io, runDrive } from "@nimbus/api/drive-runtime";
import type { ContentDrive } from "@nimbus/api/file-versions";
import type { UploadMetadata } from "@/server/contracts/uploads";
import type { UploadStore } from "@/server/upload-store";
import { uploads, type PublishResult } from "@/server/upload-publish";
export { UploadConflict, UploadMetadata } from "@/server/contracts/uploads";

export const ensureFolders = (...args: Parameters<typeof uploads.folders>) =>
  runDrive(uploads.folders(...args));

export const commitUpload = (
  store: UploadStore,
  drive: ContentDrive,
  id: string,
  metadata: UploadMetadata,
  authorize: () => Promise<Access>,
): Promise<PublishResult> =>
  runDrive(
    uploads.commit(
      store,
      drive,
      id,
      metadata,
      io("reload upload permissions", authorize),
    ),
  );
