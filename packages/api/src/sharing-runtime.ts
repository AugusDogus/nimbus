import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { auditUser, recordAudit } from "./audit";
import type { DriveFailure, DriveRefusal, PathError } from "./contracts/drive";
import type { HomesExposureRefusal } from "./contracts/home-container-sharing";
import { check, io, runDrive } from "./drive-runtime";
import { ActivityActor, FileActivityQueue } from "./file-activity";
import { mapHomesExposure } from "./home-container-sharing";
import type { Drive } from "./implementation/drive";
import { Sharing } from "./implementation/sharing";

const live = Layer.merge(
  SecureRandom.layerWebCrypto,
  Layer.succeed(Sharing, {
    hash: (password) =>
      io("hash link password", () =>
        Bun.password.hash(Redacted.value(password)),
      ),
    audit: (user, event) =>
      check("audit sharing change", () =>
        recordAudit({ ...event, actor: auditUser(user) }),
      ),
    activity: (user, path, event) =>
      check("record sharing activity", () =>
        FileActivityQueue.record(path, ActivityActor.of(user), event),
      ),
  }),
);

export const runSharing = <A>(
  program: Effect.Effect<
    A,
    DriveFailure | DriveRefusal | PathError | HomesExposureRefusal,
    Sharing | SecureRandom.SecureRandom | Drive
  >,
) => runDrive(program.pipe(Effect.provide(live), mapHomesExposure));
