import { httpDriveStore } from "@/server/http-files";
import { signedIn, shared } from "./preview-access";
import { PdfPagesRoute } from "@/server/pdf-pages-route";

export const GET = (request: Request) =>
  PdfPagesRoute.handle(request, signedIn(request), httpDriveStore);

export const sharePdf = (request: Request, token: string) =>
  PdfPagesRoute.handle(request, shared(request, token, "view"), httpDriveStore);
