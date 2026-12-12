import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import {
  reservationLifetimeMs,
  type FileRequestStore,
  type FileRequestUpload,
  type Reservation,
} from "@nimbus/api/file-request";
import {
  FilesystemCapacity,
  optionalCapacity,
  type readCapacity,
} from "@nimbus/api/filesystem-capacity";

export class Reservations extends Context.Service<
  Reservations,
  {
    readonly capacity: typeof readCapacity;
    readonly reserve: (
      ...args: Parameters<FileRequestStore["reserve"]>
    ) => Effect.Effect<Reservation, DriveFailure>;
  }
>()("@nimbus/web/server/implementation/reservations") {}

export class ReservationDenied extends Schema.TaggedError<ReservationDenied>()(
  "ReservationDenied",
  {
    reason: Schema.Literals([
      "no-space",
      "file-limit",
      "byte-limit",
      "busy",
      "unavailable",
      "undeclared",
      "oversize",
    ]),
  },
) {}

export const reserve = Effect.fn("Reservations.reserve")(function* (
  upload: Pick<FileRequestUpload, "id" | "requestId" | "uploaderHash"> & {
    size: number | undefined;
  },
  limits: {
    maxFileBytes: number | null;
    maxActive: number;
    staging: string;
    destination: string;
  },
) {
  const size = upload.size;
  if (size === undefined)
    return yield* new ReservationDenied({ reason: "undeclared" });
  if (limits.maxFileBytes !== null && size > limits.maxFileBytes)
    return yield* new ReservationDenied({ reason: "oversize" });
  const service = yield* Reservations;
  // external: A mount inside the drive can place the destination on a different disk.
  const capacities = yield* Effect.forEach(
    [limits.staging, limits.destination],
    (directory) => service.capacity(directory).pipe(optionalCapacity),
    { concurrency: 2 },
  );
  const createdAt = yield* Clock.currentTimeMillis;
  const result = yield* service.reserve(
    { ...upload, size, createdAt },
    {
      activeSince: createdAt - reservationLifetimeMs,
      maxActive: limits.maxActive,
      maxPendingBytes: FilesystemCapacity.spareBytes(
        capacities,
        FilesystemCapacity.minimumFreeBytes,
      ),
    },
  );
  if (result.kind !== "reserved")
    return yield* new ReservationDenied({ reason: result.kind });
});
