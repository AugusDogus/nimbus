import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import type { ManifestFiles } from "../contracts/updates";
import { BundleArchive } from "./bundle-archive";
import { MANIFEST_FILE, SIGNATURE_FILE } from "./release-files";

/** The whole of `file` from its start, read by position through its descriptor. */
function readFrom(file: FileHandle) {
  let position = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const buffer = new Uint8Array(1024 * 1024);
      const { bytesRead } = await file.read(
        buffer,
        0,
        buffer.byteLength,
        position,
      );
      if (bytesRead === 0) controller.close();
      else {
        position += bytesRead;
        controller.enqueue(buffer.subarray(0, bytesRead));
      }
    },
  });
}

/** Who publishes: root's copy belongs to this process's user, which must own every entry. */
export const publisher = process.getuid?.() ?? -1;

export const describe = (error: unknown) => {
  const code =
    error instanceof Error && "code" in error ? String(error.code) : null;
  if (code === "ENOSPC" || code === "EFBIG")
    return "the disk holding the releases is full or limits how large a file may grow. Free space on it, then install again";
  if (code === "EACCES" || code === "EPERM")
    return "the update store's folders do not let this step write where it must. Check their owners (see docs/updates.md), then install again";
  return error instanceof Error ? error.message : String(error);
};

export const clearTree = (tree: string) =>
  rm(tree, { recursive: true, force: true });

export const temporary = (releases: string, name: string) =>
  mkdtemp(path.join(releases, `.install-${name}-`));

export const collision = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOTEMPTY" || error.code === "EEXIST");

export const publish = (copy: string, target: string) => rename(copy, target);

export const sameManifest = async (root: string, manifest: Uint8Array) => {
  const bytes = await readFile(path.join(root, MANIFEST_FILE), {
    flag: constants.O_RDONLY | constants.O_NOFOLLOW,
  }).catch(() => null);
  return !!bytes && Buffer.from(manifest).equals(bytes);
};

export async function openDownload(staging: string) {
  const folder = await mkdtemp(path.join(staging, "download-"));
  const file = path.join(folder, "bundle.tar.gz");
  try {
    const download = await open(file, "wx+", 0o600);
    try {
      await unlink(file);
      await clearTree(folder);
      return download;
    } catch (error) {
      await download.close();
      throw error;
    }
  } catch (error) {
    await clearTree(folder);
    throw error;
  }
}

/** Read back the same unlinked descriptor that unpacking will consume. */
export async function writeBundle(
  download: FileHandle,
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
) {
  let written = 0;
  for await (const chunk of body)
    // A write may take only part of a chunk, as near a full disk or a file size limit.
    for (let offset = 0; offset < chunk.byteLength;) {
      const { bytesWritten } = await download.write(
        chunk,
        offset,
        chunk.byteLength - offset,
        written,
      );
      if (bytesWritten === 0)
        throw Object.assign(
          new Error("No byte of the bundle could be written."),
          { code: "ENOSPC" },
        );
      offset += bytesWritten;
      written += bytesWritten;
    }
  await download.sync();
  // What is on disk is what gets unpacked, so that is what is compared.
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of readFrom(download)) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  const sha256 = hash.digest("hex");

  return { sha256, size };
}

export async function unpack(download: FileHandle, tree: string) {
  await mkdir(tree, { mode: 0o755 });
  return BundleArchive.unpack(readFrom(download), tree);
}

export async function linkNatives(
  copy: string,
  name: string,
  locations: ReadonlyMap<string, string>,
) {
  for (const [native, location] of locations) {
    const link = path.join(copy, "apps/web/node_modules", native);
    // Never written through a link the bundle put on the way.
    for (
      let folder = path.dirname(link);
      folder !== copy;
      folder = path.dirname(folder)
    )
      if ((await lstat(folder).catch(() => null))?.isSymbolicLink())
        return `The bundle of release ${name} holds ${path.relative(copy, folder)}, which is a link: native packages are not linked through it.`;
    if (await lstat(link).catch(() => null))
      return `The bundle of release ${name} carries ${native}, which the image provides.`;
    // The bundle's own folder for it: one made here would not be in the signed tree.
    if (!(await lstat(path.dirname(link)).catch(() => null))?.isDirectory())
      return `The bundle of release ${name} has no ${path.relative(copy, path.dirname(link))} folder for the native packages the image provides.`;
    await symlink(location, link);
  }

  return null;
}

export async function writeManifest(
  copy: string,
  { manifest: manifestBytes, signature }: ManifestFiles,
) {
  // The bytes root verified, created, never written over: a bundle holding these names fails.
  await writeFile(path.join(copy, MANIFEST_FILE), manifestBytes, {
    mode: 0o644,
    flag: "wx",
  });
  await writeFile(path.join(copy, SIGNATURE_FILE), signature, {
    mode: 0o644,
    flag: "wx",
  });
  // Fixed, whatever the umask.
  await chmod(path.join(copy, MANIFEST_FILE), 0o644);
  await chmod(path.join(copy, SIGNATURE_FILE), 0o644);
}
