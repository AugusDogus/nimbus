import * as Duration from "effect/Duration";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import path from "node:path";
import { io } from "@nimbus/api/drive-runtime";
import { IconManifest } from "@/lib/icon-manifest";
import { IconFiles } from "../implementation/folder-icons";
import { IconThemeLibrary } from "./icon-theme-library";
import { IconThemeFiles } from "./icon-theme-files";

const manifests = Effect.runSync(
  Cache.makeWith(
    (file: string) =>
      io("read icon manifest", async () =>
        IconManifest.parse(await Bun.file(file).json()),
      ),
    {
      capacity: 128,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Duration.infinity : 0,
    },
  ),
);

export const iconFile = (
  directory: string,
  name: string,
  suffix: ".br" | ".gz" | "" = "",
) =>
  io("check icon theme file", async () => {
    const file = Bun.file(path.join(directory, name + suffix));
    return (await file.exists()) ? file : null;
  });

export const iconFiles = Layer.succeed(IconFiles, {
  served: IconThemeFiles.served,
  directory: IconThemeLibrary.directoryEffect,
  manifest: Effect.fn("IconFiles.manifest")(function* (directory: string) {
    const name = yield* io("locate icon manifest", () =>
      IconThemeFiles.manifest(directory),
    );
    if (name === null) return null;
    return yield* Cache.get(manifests, path.join(directory, name));
  }),
  read: (directory, name) =>
    io("read folder icon", async () => {
      const file = Bun.file(path.join(directory, name));
      return name.endsWith(".svg")
        ? file.text()
        : Buffer.from(await file.arrayBuffer()).toString("base64");
    }),
});

export const plain = (status: number, message: string) =>
  new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
