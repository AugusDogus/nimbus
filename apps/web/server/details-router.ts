import * as Effect from "effect/Effect";
import { protectedProcedure, router } from "@nimbus/api";
import { readableFile, runDrive } from "@nimbus/api/drive-runtime";
import { listeningLayer } from "./listening-store";
import { readingLayer } from "./reading-store";
import * as Reading from "./implementation/reading";
import { saveReadingInput } from "./contracts/reading";
import * as Listening from "./implementation/listening";
import * as Panel from "./implementation/file-panel";
import { saveListeningInput } from "./contracts/listening";
import { pathInput, activityInput } from "./contracts/details";
import { db } from "./db";
import { MediaCache } from "./media-cache";
import { FileDetailsEffects } from "./file-details";
import { FileHashEffects } from "./file-hash";
import { activityOf, panelLayer } from "./file-panel";

export const detailsRouter = router({
  info: protectedProcedure
    .input(pathInput)
    .query(({ ctx, input }) =>
      runDrive(
        Panel.info(ctx.access, input.path).pipe(
          Effect.provide(panelLayer(ctx.drive)),
        ),
      ),
    ),
  listening: protectedProcedure
    .input(pathInput)
    .query(({ ctx, input }) =>
      runDrive(
        Listening.load(ctx.access, input.path).pipe(
          Effect.provide(listeningLayer(db)),
        ),
      ),
    ),
  saveListening: protectedProcedure
    .input(saveListeningInput)
    .mutation(({ ctx, input }) =>
      runDrive(
        Listening.save(ctx.access, input).pipe(
          Effect.provide(listeningLayer(db)),
        ),
      ),
    ),
  reading: protectedProcedure
    .input(pathInput)
    .query(({ ctx, input }) =>
      runDrive(
        Reading.load(ctx.access, input.path).pipe(
          Effect.provide(readingLayer(db)),
        ),
      ),
    ),
  saveReading: protectedProcedure
    .input(saveReadingInput)
    .mutation(({ ctx, input }) =>
      runDrive(
        Reading.save(ctx.access, input).pipe(Effect.provide(readingLayer(db))),
      ),
    ),
  media: protectedProcedure
    .input(pathInput)
    .query(({ ctx, input }) =>
      runDrive(
        readableFile(ctx.access, input.path).pipe(
          Effect.flatMap(({ relative, absolute }) =>
            FileDetailsEffects.media(relative, absolute, MediaCache.current()),
          ),
        ),
      ),
    ),
  place: protectedProcedure.input(pathInput).query(({ ctx, input }) =>
    runDrive(
      readableFile(ctx.access, input.path).pipe(
        Effect.flatMap(({ relative, absolute }) =>
          FileDetailsEffects.of(relative, absolute),
        ),
        Effect.map((read) => read.place),
      ),
    ),
  ),
  hash: protectedProcedure
    .input(pathInput)
    .query(({ ctx, input, signal }) =>
      runDrive(
        readableFile(ctx.access, input.path).pipe(
          Effect.flatMap(({ relative, absolute }) =>
            FileHashEffects.of(relative, absolute, signal),
          ),
        ),
      ),
    ),
  sharing: protectedProcedure.input(pathInput).query(({ ctx, input }) =>
    runDrive(
      Panel.readableItem(ctx.access, input.path).pipe(
        Effect.flatMap(({ relative }) => Panel.sharingOf(ctx.access, relative)),
        Effect.provide(panelLayer(ctx.drive)),
      ),
    ),
  ),
  activity: protectedProcedure.input(activityInput).query(({ ctx, input }) =>
    runDrive(
      Panel.readableItem(ctx.access, input.path).pipe(
        Effect.flatMap(({ relative }) =>
          activityOf(db, ctx.access, relative, input),
        ),
        Effect.provide(panelLayer(ctx.drive)),
      ),
    ),
  ),
});
