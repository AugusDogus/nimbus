import { signedIn, shared } from "./preview-access";
import { ThumbnailRoute } from "../thumbnail-route";

export const GET = (request: Request) =>
  ThumbnailRoute.serve(request, signedIn(request));
export const shareThumbnail = (request: Request, token: string) =>
  ThumbnailRoute.serve(request, shared(request, token, "thumbnail"));
