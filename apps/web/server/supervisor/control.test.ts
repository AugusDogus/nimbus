import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "nimbus-control-cli-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("a check whose connection is lost says so and what to do, without a stack trace", async () => {
  const socket = path.join(directory, "control.sock");
  const server = Bun.listen({
    unix: socket,
    socket: {
      data(connection, bytes) {
        if (bytes.toString().startsWith("GET /status "))
          connection.write(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
          );
        connection.end();
      },
    },
  });
  try {
    const cli = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "control.ts"),
        "update",
        "check",
      ],
      {
        env: { ...process.env, NIMBUS_SUPERVISOR_SOCKET: socket },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [stderr, code] = await Promise.all([
      new Response(cli.stderr).text(),
      cli.exited,
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("control.ts update status");
    expect(stderr.trim().split("\n")).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});
