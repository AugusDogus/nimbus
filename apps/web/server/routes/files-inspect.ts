import { httpDriveStore } from "@/server/http-files";
import { signedIn, shared } from "./preview-access";
import { InspectRoute } from "@/server/inspect-route";

export const GET = (request: Request) =>
  InspectRoute.handle(request, signedIn(request), httpDriveStore);

export const shareInspect = (request: Request, token: string) =>
  InspectRoute.handle(request, shared(request, token, "view"), httpDriveStore);
