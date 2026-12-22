import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Drive, DriveFailure } from "@nimbus/api/drive-runtime";
import type { OpenedDriveFile } from "@nimbus/api/drive-file";
import { linkTargets } from "@nimbus/api/link-targets-testing";
import { requestClock } from "../testing/request-clock";
import { PreviewViews, view } from "./preview-views";

function fixture(held = true) {
  const events: string[] = [];
  const relative = "preview-views.ts";
  const root = import.meta.dirname + "/";
  const share = {
    id: "share",
    token: "token",
    targets: linkTargets(relative),
    createdBy: "user",
    createdAt: 0,
    expiresAt: null,
    passwordHash: null,
    downloadCount: 0,
    maxDownloads: 1,
    mode: "download" as const,
  };
  const account = {
    share,
    relative,
    access: {
      require: () => {
        events.push("authorize");
      },
    },
    held: Effect.sync(() => {
      events.push("held");
      return held;
    }),
  };
  const clock = requestClock();
  const request = new Request("https://example.test/preview");
  const read = (
    claim: boolean,
    render: (file: OpenedDriveFile) => Effect.Effect<Response, DriveFailure>,
  ) =>
    view(
      request,
      account,
      () => null,
      ({ file }) => render(file),
      (status) => new Response(null, { status }),
    ).pipe(
      Effect.provideService(PreviewViews, {
        claim: () =>
          Effect.sync(() => {
            events.push("claim");
            return claim;
          }),
        refund: () =>
          Effect.sync(() => {
            events.push("refund");
          }),
      }),
      Effect.provideService(Drive, {
        root: () => root,
        locate: () => Effect.succeed({ relative, absolute: root + relative }),
        join: (base, part) => base + part,
        stat: () => Effect.succeed(null),
        statChildren: () => Effect.die("unexpected bulk read"),
        children: () => Effect.die("unexpected listing"),
      }),
    );
  return { events, read, clock };
}

it.effect("a denied claim leaves the renderer idle", () =>
  Effect.gen(function* () {
    const { events, read } = fixture();
    const response = yield* read(false, () => Effect.die("denied render"));
    expect(response.status).toBe(404);
    expect(events).toEqual(["authorize", "claim"]);
  }),
);

it.effect(
  "an interrupted preview closes its descriptor and refunds the claim",
  () =>
    Effect.gen(function* () {
      const { events, read, clock } = fixture();
      const opened: OpenedDriveFile[] = [];
      const fiber = yield* clock.fork(
        read(true, (file) =>
          Effect.gen(function* () {
            opened.push(file);
            clock.dispatched();
            return yield* Effect.never;
          }),
        ),
      );
      yield* Fiber.interrupt(fiber);
      expect(events).toEqual(["authorize", "claim", "refund"]);
      expect(opened[0]?.handle.fd).toBe(-1);
    }),
);

it.effect("a failed render refunds the claim and preserves its cause", () =>
  Effect.gen(function* () {
    const { events, read } = fixture();
    const failed = new DriveFailure({
      operation: "render",
      cause: "unavailable",
    });
    expect(yield* Effect.flip(read(true, () => failed))).toBe(failed);
    expect(events).toEqual(["authorize", "claim", "refund"]);
  }),
);

it.effect(
  "a preview its link stops holding once the file is open is refused, its body closed and its view refunded",
  () =>
    Effect.gen(function* () {
      const { events, read } = fixture(false);
      const body = new ReadableStream({
        cancel: () => {
          events.push("closed");
        },
      });
      const response = yield* read(true, () =>
        Effect.succeed(new Response(body)),
      );
      expect(response.status).toBe(404);
      expect(events).toEqual([
        "authorize",
        "claim",
        "held",
        "closed",
        "refund",
      ]);
    }),
);
