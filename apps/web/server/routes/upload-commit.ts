import type { Access } from "@nimbus/api/access";
import { io, runDrive } from "@nimbus/api/drive-runtime";
import type { ContentDrive } from "@nimbus/api/file-versions";
import type { UploadMetadata } from "@/server/contracts/uploads";
import type { UploadStore } from "@/server/upload-store";
import { uploads, type PublishResult } from "@/server/upload-publish";
export { UploadMetadata } from "@/server/contracts/uploads";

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
