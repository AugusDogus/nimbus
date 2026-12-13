import { httpDriveStore } from "@/server/http-files";
import {
  requestDetails,
  unlockRequest,
} from "@/server/implementation/public-links";
import { publicLink } from "@/server/public-link-runtime";

export const GET = publicLink((request, token) =>
  requestDetails(request, token, httpDriveStore),
);
export const POST = publicLink(unlockRequest);
