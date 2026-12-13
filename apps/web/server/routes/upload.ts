import {
  httpDriveStore,
  requestAccessEffect,
  serveHttp,
} from "@/server/http-files";
import { tusFailure } from "@/server/tus-failure";
import { uploadHandler } from "@/server/upload-publish";
import { signedInServer } from "./upload-server";

const handle = uploadHandler((store) =>
  signedInServer({
    store,
    drive: httpDriveStore,
    access: requestAccessEffect,
    fail: tusFailure,
  }),
);
const handler = (request: Request) => serveHttp(handle(request));
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
