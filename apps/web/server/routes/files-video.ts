import { httpDriveStore } from "../http-files";
import { VideoRoute } from "../video-route";
import { shared, signedIn } from "./preview-access";

export const GET = (request: Request) =>
  VideoRoute.handle(request, signedIn(request), httpDriveStore);

export const shareVideo = (request: Request, token: string) =>
  VideoRoute.handle(request, shared(request, token, "view"), httpDriveStore);
