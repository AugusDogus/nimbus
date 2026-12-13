import * as Effect from "effect/Effect";
import type { Access } from "../access";
import { DriveRefusal } from "../contracts/drive";
import type { updateRequest } from "../contracts/sharing";
import type { FileRequest, FileRequestStore } from "../file-request";
import { authorize } from "./access";
import { io } from "./drive";
import { Sharing, requireFutureExpiry } from "./sharing";

const notFound = () =>
  new DriveRefusal({
    code: "NOT_FOUND",
    message:
      "This file request was revoked or belongs to someone else. Refresh the list.",
  });

const owned = (store: FileRequestStore, userId: string) =>
  io("list file requests", () => store.list(userId));

export const list = Effect.fn("FileRequests.list")(function* (
  store: FileRequestStore,
  userId: string,
) {
  const requests = yield* owned(store, userId);
  return requests.map(({ passwordHash, ...request }) => ({
    ...request,
    passwordProtected: passwordHash !== null,
  }));
});

export const update = Effect.fn("FileRequests.update")(function* (
  store: FileRequestStore,
  access: Access,
  input: typeof updateRequest.Type,
) {
  yield* requireFutureExpiry(input.expiresAt);
  const requests = yield* owned(store, access.user.id);
  const existing = requests.find((request) => request.id === input.id);
  if (!existing) return yield* notFound();
  yield* authorize(access, existing.path, "admin");
  const host = yield* Sharing;
  const passwordHash =
    input.password.kind === "keep"
      ? existing.passwordHash
      : input.password.kind === "set"
        ? yield* host.hash(input.password.value)
        : null;
  const updated = yield* io("update file request", () =>
    store.update(existing.id, access.user.id, {
      expiresAt: input.expiresAt,
      note: input.note || null,
      maxFileBytes: input.maxFileBytes,
      maxFiles: input.maxFiles,
      maxTotalBytes: input.maxTotalBytes,
      passwordHash,
    }),
  );
  if (!updated) return yield* notFound();
  yield* host.audit(access.user, {
    action: "file_request.updated",
    target: { type: "file_request", id: updated.id, label: updated.path },
    details: { password: input.password.kind, expiresAt: updated.expiresAt },
  });
  return { id: updated.id };
});

export const remove = Effect.fn("FileRequests.remove")(function* (
  store: FileRequestStore,
  access: Access,
  request: FileRequest,
) {
  const host = yield* Sharing;
  yield* io("revoke file request", () =>
    store.revoke(request.id, request.createdBy),
  );
  yield* host.audit(access.user, {
    action: "file_request.revoked",
    target: { type: "file_request", id: request.id, label: request.path },
  });
});

export const revoke = Effect.fn("FileRequests.revoke")(function* (
  store: FileRequestStore,
  access: Access,
  id: string,
) {
  const requests = yield* owned(store, access.user.id);
  const request = requests.find((entry) => entry.id === id);
  if (request?.createdBy === access.user.id)
    yield* remove(store, access, request);
});
