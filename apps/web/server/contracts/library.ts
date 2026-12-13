import * as Schema from "effect/Schema";

export const DeviceError = Schema.Struct({
  code: Schema.Literals([
    "invalid_request",
    "authorization_required",
    "token_invalid",
    "token_revoked",
    "library_unavailable",
    "library_too_large",
    "item_not_found",
    "poster_not_available",
    "poster_failed",
    "not_found",
    "method_not_allowed",
    "forbidden_origin",
    "stream_invalid",
    "stream_expired",
    "stream_source_changed",
    "rate_limited",
    "slow_down",
    "service_unavailable",
  ]),
  message: Schema.String,
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
  interval: Schema.optionalKey(Schema.Number),
});
export type DeviceError = typeof DeviceError.Type;

export class DeviceRefusal extends Schema.TaggedError<DeviceRefusal>()(
  "DeviceRefusal",
  { error: DeviceError },
) {}

export class PairingDenied extends Schema.TaggedError<PairingDenied>()(
  "PairingDenied",
  {
    error: Schema.Struct({
      kind: Schema.Literals([
        "invalid",
        "forbidden",
        "not_found",
        "rate_limited",
      ]),
      message: Schema.String,
      retryAfterSeconds: Schema.optionalKey(Schema.Number),
    }),
  },
) {}

export class LibraryDenied extends Schema.TaggedError<LibraryDenied>()(
  "LibraryDenied",
  {
    error: Schema.Union([
      Schema.Struct({
        kind: Schema.Literals(["invalid", "forbidden", "not_found"]),
        message: Schema.String,
      }),
      Schema.Struct({
        kind: Schema.Literal("confirm_devices"),
        message: Schema.String,
        devices: Schema.mutable(Schema.Array(Schema.String)),
      }),
    ]),
  },
) {}
