import { constants } from "node:fs";
import { open, readdir, readlink, rename, rm } from "node:fs/promises";
import path from "node:path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { ReleaseState } from "../contracts/updates";
import { UpdateSchedule } from "./update-schedule";

export type { ReleaseState } from "../contracts/updates";

/**
 * The installed releases (see docs/updates.md): `<releases>/<name>/` for each, holding the
 * signed manifest it was installed from (`release-manifest.json`, `release-manifest.sig`), and
 * `<releases>/state.json` with what runs and what ran. Only the supervisor's user writes here.
 */
const decodeState = Schema.decodeUnknownOption(
  Schema.fromJsonString(ReleaseState),
);

/** A regular file's bytes, never read through a link or from a pipe or device. */
export async function readPlain(
  file: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw Object.assign(new Error(`${file} is not a regular file`), {
        code: "EFTYPE",
      });
    return new Uint8Array(await handle.readFile());
  } finally {
    await handle.close();
  }
}

export const MANIFEST_FILE = "release-manifest.json";
export const SIGNATURE_FILE = "release-manifest.sig";
const STATE_FILE = "state.json";
let writes = 0;

export const ReleaseFiles = {
  empty: (): ReleaseState => ({
    current: null,
    previous: null,
    pending: null,
    watermarks: {},
    lastCheck: null,
    schedule: UpdateSchedule.standard,
    lastAutomatic: null,
  }),

  /** The key of `identity`'s watermark. */
  watermarkKey: (identity: { repository: string; channel: string }) =>
    `${identity.repository} ${identity.channel}`,

  /** The state, or `fallback` when none was written yet. A damaged state file is an error. */
  async read(
    releases: string,
    fallback: ReleaseState,
  ): Promise<
    { ok: true; value: ReleaseState } | { ok: false; message: string }
  > {
    let text: string;
    try {
      text = new TextDecoder().decode(
        await readPlain(path.join(releases, STATE_FILE)),
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return { ok: true, value: fallback };
      // Unreadable is as unknown as damaged: the same refusal, never a stopped startup.
      return {
        ok: false,
        message: `${path.join(releases, STATE_FILE)} could not be read (${error instanceof Error && "code" in error ? String(error.code) : "unknown error"}), so Nimbus does not know which release ran last. It starts the image's built-in release; check the file's owner and permissions, or remove it to start afresh, which forgets which releases ran here.`,
      };
    }
    const parsed = decodeState(text);
    return Option.isSome(parsed)
      ? { ok: true, value: parsed.value }
      : {
          ok: false,
          message: `${path.join(releases, STATE_FILE)} is damaged, so Nimbus does not know which release ran last. It starts the image's built-in release; remove the file to start afresh, which forgets which releases ran here.`,
        };
  },

  /**
   * Write the state whole and durably: a crash or power loss leaves the old state or the new
   * one. Each write has a temporary file of its own; the caller keeps writes in order.
   */
  async write(releases: string, state: ReleaseState) {
    const file = path.join(releases, STATE_FILE);
    const temporary = `${file}.${process.pid}.${++writes}.tmp`;
    const handle = await open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    const folder = await open(releases, "r");
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  },

  /** Installed release names, newest build first. Staging leftovers are not releases. */
  async installed(releases: string) {
    let names: string[];
    try {
      names = (await readdir(releases, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return [];
      throw error;
    }
    const sequence = (name: string) =>
      Number(/-(\d+)-[0-9a-f]{12}$/.exec(name)?.[1] ?? 0);
    return names.sort((a, b) => sequence(b) - sequence(a));
  },
} as const;

export async function entries(releases: string) {
  try {
    return await readdir(releases);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  }
}

export const releasePath = (parent: string, name: string) =>
  path.join(parent, name);
export const nativeTarget = (root: string, name: string) =>
  readlink(path.join(root, "apps/web/node_modules", name)).catch(() => null);
export const remove = (releases: string, name: string) =>
  rm(path.join(releases, name), { recursive: true, force: true });
export const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
