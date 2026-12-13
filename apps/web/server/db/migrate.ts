import * as Effect from "effect/Effect";
import path from "node:path";
import { backups } from "../backup";
import { getConfigRoot } from "../storage-paths";
import { DatabaseFiles } from "./database-files";
import { client, databasePath } from "./index";
import { upgradeDatabaseEffect } from "./migrate-database";

try {
  DatabaseFiles.requireWritable(client, databasePath);
  await upgradeDatabaseEffect(
    client,
    backups()
      .runEffect()
      .pipe(
        Effect.map(({ name }) => path.join(getConfigRoot(), "backups", name)),
      ),
  ).pipe(
    Effect.mapError((failure) => failure.cause),
    Effect.runPromise,
  );
  DatabaseFiles.restrict(databasePath);
} finally {
  client.close();
}
console.info("Nimbus database is ready.");
