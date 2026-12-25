import * as Effect from "effect/Effect";
import { check, io, type DriveFailure } from "@nimbus/api/drive-runtime";
import { FileStore } from "@tus/file-store";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  link,
  lstat,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { getDataRoot } from "@nimbus/api/data-root";
import { DriveFile } from "@nimbus/api/drive-file";
import { isFsError } from "@nimbus/api/safe-path";
import { Staging } from "@nimbus/api/staging";

// Errors from filesystems or nested mounts that cannot hardlink or rename between each other.
const crossDevice = ["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM"];

export class UploadStore extends FileStore {
  static readonly stage = Effect.fn("UploadStore.stage")(function* (
    expirationPeriodInMilliseconds: number,
  ) {
    const directory = path.join(getDataRoot(), ".nimbus", "uploads");
    yield* io("create upload staging directory", () =>
      mkdir(directory, { recursive: true }),
    );
    return yield* check(
      "initialize tus upload store",
      () => new UploadStore({ directory, expirationPeriodInMilliseconds }),
    );
  });

  static relativeLocation(published: string) {
    const relative = path.relative(getDataRoot(), published);
    return relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
      ? relative.split(path.sep).join("/")
      : null;
  }

  static createFolder(directory: string) {
    return io("create upload folder", () => mkdir(directory));
  }

  async isFinished(id: string) {
    try {
      await readFile(path.join(this.directory, `${id}.done`));
      return true;
    } catch (error) {
      if (isFsError(error, "ENOENT")) return false;
      throw error;
    }
  }

  /** Where a finished upload was published, as its marker recorded, or null if unfinished. */
  async publishedTo(id: string) {
    try {
      return await readFile(path.join(this.directory, `${id}.done`), "utf8");
    } catch (error) {
      if (isFsError(error, "ENOENT")) return null;
      throw error;
    }
  }

  override async getUpload(id: string) {
    const upload = await super.getUpload(id);
    // Published files may be edited by other programs. Keep the tus offset fixed
    // at the original length so retries cannot write through the staging link.
    if (upload.size !== undefined && (await this.isFinished(id))) {
      upload.offset = upload.size;
    }
    return upload;
  }

  async isPublishedAt(id: string, destination: string) {
    const [staged, existing] = await Promise.all([
      lstat(path.join(this.directory, id)),
      lstat(destination),
    ]);
    return (
      existing.isFile() &&
      staged.dev === existing.dev &&
      staged.ino === existing.ino
    );
  }

  async publish(id: string, destination: string) {
    if (await this.isFinished(id)) return;
    const source = path.join(this.directory, id);
    let copied = false;
    let created = true;
    try {
      // link is atomic and refuses to overwrite an existing destination. Retain
      // the staging name for tus HEAD/PATCH retries without duplicating bytes.
      await link(source, destination);
    } catch (error) {
      if (isFsError(error, "EEXIST")) {
        created = false;
        // Recover a completion interrupted after linking but before its marker.
        if (!(await this.isPublishedAt(id, destination))) {
          throw error;
        }
      } else if (crossDevice.some((code) => isFsError(error, code))) {
        // A nested mount, or a filesystem without hardlinks: copy onto the destination's
        // filesystem first, so the file appears whole, never half written.
        const incoming = await Staging.onFilesystemOf(
          getDataRoot(),
          source,
          destination,
        );
        try {
          await link(incoming.path, destination);
        } catch (linkError) {
          if (!crossDevice.some((code) => isFsError(linkError, code)))
            throw linkError;
          await copyFile(incoming.path, destination, constants.COPYFILE_EXCL);
        } finally {
          await incoming.discard();
        }
        copied = true;
      } else {
        throw error;
      }
    }
    if (created) await this.requireLandedAt(destination);
    await this.markFinished(id, destination, copied);
  }

  /**
   * Publishing names the destination by path, so a folder on it swapped for a symlink would put
   * the file elsewhere. Check through a descriptor that the new file is where it was meant to
   * be, and remove it otherwise. The staging folder sits at `<data root>/.nimbus/uploads`.
   */
  private async requireLandedAt(destination: string) {
    const placed = await lstat(destination);
    const landed = await DriveFile.identityAt(
      destination,
      path.resolve(this.directory, "..", ".."),
    );
    if (landed?.dev === placed.dev && landed.ino === placed.ino) return;
    const now = await lstat(destination).catch(() => null);
    if (now?.dev === placed.dev && now.ino === placed.ino)
      await unlink(destination);
    throw DriveFile.swapped();
  }

  /**
   * Publish over an existing file. `commit` moves the staged content over the destination,
   * atomically on the same filesystem; it defaults to a plain rename.
   */
  replace(
    id: string,
    destination: string,
    commit: (incoming: string) => Promise<unknown> = (incoming) =>
      rename(incoming, destination),
  ) {
    return this.replaceEffect(id, destination, (incoming) =>
      io("commit upload replacement", () => commit(incoming)),
    ).pipe(
      Effect.mapError((failure) => failure.cause),
      Effect.runPromise,
    );
  }

  replaceEffect(
    id: string,
    destination: string,
    commit: (incoming: string) => Effect.Effect<unknown, DriveFailure>,
  ) {
    const source = path.join(this.directory, id);
    const temporary = path.join(this.directory, `${id}.replace`);
    const finished = io("read upload completion", () => this.isFinished(id));
    const localCopy = io("retain staged upload", () =>
      this.retain(source, temporary),
    );
    const mark = io("mark replacement complete", () =>
      this.markFinished(id, destination, false),
    );
    return Effect.gen(function* () {
      if (yield* finished) return;
      const incoming = yield* io("stage upload on destination filesystem", () =>
        Staging.onFilesystemOf(getDataRoot(), source, destination),
      );
      const replace =
        incoming.path === source
          ? localCopy.pipe(Effect.andThen(() => commit(temporary)))
          : Effect.suspend(() => commit(incoming.path));
      const outcome = yield* Effect.exit(replace);
      yield* io("clear staged replacement", async () => {
        await rm(temporary, { force: true });
        await incoming.discard();
      });
      yield* outcome;
      yield* mark;
    }).pipe(Effect.uninterruptible);
  }

  private async retain(source: string, temporary: string) {
    await rm(temporary, { force: true });
    try {
      await link(source, temporary);
    } catch (error) {
      if (!crossDevice.some((code) => isFsError(error, code))) throw error;
      await copyFile(source, temporary);
    }
  }

  private async markFinished(
    id: string,
    destination: string,
    removeOnFailure: boolean,
  ) {
    const marker = path.join(this.directory, `${id}.done`);
    const temporaryMarker = `${marker}.tmp`;
    try {
      await writeFile(temporaryMarker, destination);
      await rename(temporaryMarker, marker);
    } catch (error) {
      // Copies cannot be recognized by inode on retry. Remove only the new copy;
      // the complete staged upload remains available for another attempt.
      if (removeOnFailure) await unlink(destination);
      throw error;
    } finally {
      await rm(temporaryMarker, { force: true });
    }
  }
}
