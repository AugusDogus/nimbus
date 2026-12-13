import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  decodeInstallerAnswer,
  type InstallerRequest,
} from "../contracts/supervisor";
import { UpdateRefusal } from "../contracts/updates";
import { InstallerHost } from "../implementation/supervisor-installer";
import { publishReleaseEffect } from "../updates/release-installer";
import { TrustRoot } from "../updates/trust-root";
import { Credentials, type Ids } from "./credentials";
import { PROTOCOL_VERSION } from "./protocol";
import { TestSeams } from "./test-seams";
import { Users } from "./users";

/** At most this much of what the installer says is read, and of each line it logs. */
const INSTALLER_OUTPUT_BYTES = 256 * 1024;
const printable = (text: string, length: number) =>
  text.replace(/[^\x20-\x7e\u00a0-\uffff]/g, " ").slice(0, length);

export function installerLayer({
  builtInRoot,
  staging,
  releases,
  owner,
  keysFile,
  updateIds,
  log,
}: {
  builtInRoot: string;
  staging: string;
  releases: string;
  owner: number;
  keysFile: string | null;
  updateIds: Ids | null;
  log: (message: string) => void;
}) {
  const searchPath = process.env.PATH;
  const asUpdateUser = (command: string[]) =>
    updateIds ? Users.dropTo(updateIds, command) : command;
  const execute = Effect.fn("Installer.execute")(function* (
    request: InstallerRequest,
  ) {
    const result = yield* Effect.tryPromise({
      try: () => exchange(request),
      catch: (cause) =>
        new UpdateRefusal({
          message:
            "The installer could not complete the request. Nothing was installed.",
          cause,
        }),
    });
    if (result.refused !== undefined)
      return yield* new UpdateRefusal({ message: result.refused });
    const { code, output } = result;
    const answer = yield* decodeInstallerAnswer(output).pipe(
      Effect.mapError(
        (cause) =>
          new UpdateRefusal({
            message: `The installer exited with code ${code} without saying how it went. Nothing was installed.`,
            cause,
          }),
      ),
    );
    if (!answer.ok)
      return yield* new UpdateRefusal({
        message: printable(answer.message, 1000),
      });
    return answer;
  });

  async function exchange(request: InstallerRequest) {
    const child = Bun.spawn(
      asUpdateUser([
        process.execPath,
        path.join(builtInRoot, "apps/web/server/supervisor/installer.ts"),
      ]),
      {
        // A working folder the image owns, so no bunfig.toml it left in staging is read.
        cwd: path.join(builtInRoot, "apps/web"),
        // No secret of the application, no home, and staging for its temporary files.
        env: {
          PATH: searchPath ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: "/nonexistent",
          TMPDIR: staging,
          NODE_ENV: "production",
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          ...(keysFile ? { [TestSeams.names.keysFile]: keysFile } : {}),
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    if (updateIds) {
      // Checked before it is given anything to do, once setpriv has dropped everything.
      const wrong = await Credentials.untilDropped(child.pid, updateIds, {
        running: () => child.exitCode === null,
      });
      if (wrong) {
        child.kill("SIGKILL");
        await child.exited;
        return {
          refused: `The installer was not started as the update user with nothing more (${wrong}), so nothing was installed.`,
        };
      }
    }
    void child.stdin.write(JSON.stringify(request));
    void child.stdin.end();
    const logged = (async () => {
      let text = "";
      for await (const chunk of child.stderr) {
        if (text.length < INSTALLER_OUTPUT_BYTES)
          text += new TextDecoder().decode(chunk);
      }
      for (const line of text.split("\n").filter(Boolean).slice(0, 50))
        log(`installer: ${printable(line, 300)}`);
    })();
    let output = "";
    for await (const chunk of child.stdout)
      if (output.length < INSTALLER_OUTPUT_BYTES)
        output += new TextDecoder().decode(chunk);
    const [code] = await Promise.all([child.exited, logged]);
    return { code, output: output.trim().split("\n").at(-1) ?? "" };
  }
  const processes =
    updateIds === null
      ? null
      : {
          list: Effect.tryPromise({
            try: () => Credentials.processesOf(updateIds.uid),
            catch: (cause) =>
              new UpdateRefusal({
                message:
                  "The supervisor could not check the update user's processes. Nothing was published.",
                cause,
              }),
          }),
          // The kernel signals all processes in a single pass, including ones still forking.
          kill: Effect.tryPromise({
            try: async () => {
              await Bun.spawn(
                Users.dropTo(updateIds, [
                  process.execPath,
                  "-e",
                  "process.kill(-1, 'SIGKILL')",
                ]),
                {
                  stdio: ["ignore", "ignore", "ignore"],
                  env: { PATH: searchPath ?? "" },
                },
              ).exited;
            },
            catch: (cause) =>
              new UpdateRefusal({
                message:
                  "The supervisor could not stop the update user's processes. Nothing was published.",
                cause,
              }),
          }),
        };
  return Layer.succeed(InstallerHost, {
    staging,
    execute,
    processes,
    log,
    trust: Effect.promise(() => TrustRoot.load(builtInRoot, keysFile)).pipe(
      Effect.flatMap((result) =>
        result.ok
          ? Effect.succeed(result.value)
          : new UpdateRefusal({ message: result.message }),
      ),
    ),
    publish: (request, trust) =>
      publishReleaseEffect({
        staging,
        releases,
        owner,
        trust,
        builtInRoot,
        manifest: new Uint8Array(Buffer.from(request.manifest, "base64")),
        signature: new Uint8Array(Buffer.from(request.signature, "base64")),
        supervisorProtocol: PROTOCOL_VERSION,
      }),
  });
}
