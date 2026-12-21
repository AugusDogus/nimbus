/** Input handed to the browser's inflater at a time: deflate expands it 1032 times at most. */
const INPUT_BYTES = 4096;

/**
 * `data`, zlib-compressed, inflated by the browser's own DecompressionStream no further than
 * just past `limit` bytes. The input goes in a few kilobytes at a time, as the output is read, so
 * a small stream that claims gigabytes is stopped after at most a few megabytes past the limit;
 * the caller refuses what comes back longer than `limit`. Damaged data rejects.
 */
async function zlib(data: Uint8Array, limit: number): Promise<Uint8Array> {
  let at = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (at >= data.byteLength) controller.close();
        else controller.enqueue(data.slice(at, (at += INPUT_BYTES)));
      },
    },
    { highWaterMark: 0 },
  );
  const reader = input
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      break;
    }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export const Inflate = { zlib } as const;
