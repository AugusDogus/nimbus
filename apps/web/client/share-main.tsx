import "@/app/globals.css";
import "@/app/fonts.css";
import { FilePreview } from "@/app/drive/files/preview-dialog";
import { NimbusIcon, PublicShare } from "@/app/share/public-share";
import { SharePageData } from "@/app/share/share-page-data";
import { publicShareQuery, ShareResult } from "@/app/share/share-result";
import { createQueryClient } from "@/lib/query-client";
import { hydratePublicPage, readPublicPage } from "./public-page";

const data = readPublicPage(SharePageData.parse);
const queryClient = createQueryClient();
queryClient.setQueryData(
  publicShareQuery(data.token, "").queryKey,
  data.result,
);
// With its code here first, the preview hydrates in place: the image the page arrived with
// stays, and is not downloaded again. So do a folder's icons. The server preloads that code
// with the page.
void (
  ShareResult.previewsFile(data.result)
    ? FilePreview.preload()
    : ShareResult.listsFolder(data.result)
      ? NimbusIcon.preload()
      : Promise.resolve()
).then(() =>
  hydratePublicPage(queryClient, <PublicShare token={data.token} />),
);
