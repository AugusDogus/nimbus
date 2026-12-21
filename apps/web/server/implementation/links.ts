import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import type { Share } from "@nimbus/api/drive-store";
import { FileRequest } from "@nimbus/api/file-request";
import { LinkTargets } from "@nimbus/api/link-targets";
import {
  DriveRefusal,
  type DriveFailure,
  existing,
} from "@nimbus/api/drive-runtime";
import { DeadShareMessage } from "../dead-share-message";
import { SharePolicy } from "../share-policy";

type Read<A> = Effect.Effect<A, DriveFailure>;
export type Lookup =
  | { token: string; id?: never }
  | { id: string; token?: never };
export class Links extends Context.Service<
  Links,
  {
    readonly share: (token: string) => Read<Share | null>;
    readonly revoked: (token: string) => Read<boolean>;
    readonly request: (lookup: Lookup) => Read<FileRequest | null>;
    readonly access: (
      userId: string,
    ) => Effect.Effect<Access, DriveFailure | DriveRefusal>;
  }
>()("@nimbus/web/server/implementation/links") {}

const unavailableShare = "This share link is no longer available.";
const unavailableRequest =
  "This upload link has expired or been revoked. Ask the person who sent it for a new link.";

const unavailable = (message: string) =>
  new DriveRefusal({ code: "NOT_FOUND", message });

const creator = Effect.fn("Links.creator")(function* (
  createdBy: string,
  message: string,
) {
  const links = yield* Links;
  return yield* links.access(createdBy).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "UNAUTHORIZED" ? unavailable(message) : error,
    }),
  );
});

export const download = Effect.fn("Links.download")(function* (
  token: string,
  exhausted: "allow" | "refuse",
) {
  const links = yield* Links;
  const share = yield* links.share(token);
  if (!share)
    return yield* unavailable(
      (yield* links.revoked(token))
        ? DeadShareMessage.revoked
        : DeadShareMessage.unknown,
    );
  const availability = SharePolicy.availability(
    share,
    yield* Clock.currentTimeMillis,
  );
  if (
    availability.kind === "expired" ||
    (availability.kind === "exhausted" && exhausted === "refuse")
  )
    return yield* unavailable(DeadShareMessage[availability.kind]);
  const access = yield* creator(share.createdBy, unavailableShare);
  const open = LinkTargets.fromStored(
    share.targets.filter((target) => access.can(target, "admin")),
  );
  if (!open) return yield* unavailable(unavailableShare);
  return { share, access, open };
});

const nothing: readonly string[] = [];

export const openNow = Effect.fn("Links.openNow")(function* (token: string) {
  return yield* download(token, "allow").pipe(
    Effect.map(({ open }): readonly string[] => open),
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND"
          ? Effect.succeed(nothing)
          : Effect.fail(error),
    }),
  );
});

export const stillOpens = Effect.fn("Links.stillOpens")(function* (
  token: string,
  within: string,
) {
  return (yield* openNow(token)).includes(within);
});

export const upload = Effect.fn("Links.upload")(function* (lookup: Lookup) {
  const links = yield* Links;
  const request = yield* links.request(lookup);
  if (
    !request ||
    FileRequest.availability(request, yield* Clock.currentTimeMillis).kind !==
      "available"
  )
    return yield* unavailable(unavailableRequest);
  const owner = yield* creator(request.createdBy, unavailableRequest);
  if (!owner.can(request.path, "admin"))
    return yield* unavailable(unavailableRequest);
  const folder = yield* existing(request.path).pipe(
    Effect.catchTags({
      DriveRefusal: (error) =>
        error.code === "NOT_FOUND" ? unavailable(unavailableRequest) : error,
    }),
  );
  if (!folder.stats.isDirectory())
    return yield* unavailable(unavailableRequest);
  return { request, owner };
});
