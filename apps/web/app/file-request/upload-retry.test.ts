import { expect, test } from "bun:test";
import * as tus from "tus-js-client";
import { shouldRetryUpload } from "./upload-retry";

/** Sends one file to a server that answers its first creation request with `refusal`. */
async function send(refusal: number) {
  let creations = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "POST") {
        creations++;
        return creations === 1
          ? new Response("Not now", { status: refusal })
          : new Response(null, {
              status: 201,
              headers: { Location: "/upload/one" },
            });
      }
      const sent = (await request.arrayBuffer()).byteLength;
      return new Response(null, {
        status: 204,
        headers: { "Upload-Offset": String(sent) },
      });
    },
  });
  try {
    return await new Promise<"uploaded" | "failed">((resolve) => {
      new tus.Upload(Buffer.from("photo"), {
        endpoint: `${server.url}upload`,
        retryDelays: [0],
        onShouldRetry: shouldRetryUpload,
        onSuccess: () => resolve("uploaded"),
        onError: () => resolve("failed"),
      }).start();
    });
  } finally {
    await server.stop(true);
  }
}

test("a file refused because too many arrived at once is sent again", async () => {
  expect(await send(429)).toBe("uploaded");
});

test("server errors and busy uploads are retried, other refusals are final", async () => {
  expect(await send(503)).toBe("uploaded");
  expect(await send(423)).toBe("uploaded");
  expect(await send(409)).toBe("uploaded");
  expect(await send(413)).toBe("failed");
  expect(await send(401)).toBe("failed");
});
