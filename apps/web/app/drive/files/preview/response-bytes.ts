/**
 * A response's body, read no further than `limit` bytes: refused at once when its length says
 * it is larger, and otherwise counted chunk by chunk and cancelled as soon as it passes the
 * limit, so a body with no length, or a wrong one, is never buffered whole.
 */
async function read(
  response: Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | "too-large"> {
  const body = response.body;
  if (Number(response.headers.get("content-length")) > limit) {
    await body?.cancel();
    return "too-large";
  }
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return "too-large";
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export const ResponseBytes = { read } as const;
