/** The largest office file previewed, and how long a worker may spend reading one. */
const FILE_LIMIT = 50 * 1024 * 1024;
const WORKER_TIMEOUT = 20_000;

const loadFailed = (status: number) =>
  new Error(
    status === 404
      ? "This file no longer exists. Refresh the folder to see its current contents."
      : "The preview could not be loaded. The file is unchanged; download it to open it on your device.",
  );

/** The file's bytes, or `too-large` past the limit, read no further than its size says. */
async function bytes(
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array | "too-large"> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw loadFailed(response.status);
  if (Number(response.headers.get("content-length")) > FILE_LIMIT) {
    await response.body?.cancel();
    return "too-large";
  }
  const body = new Uint8Array(await response.arrayBuffer());
  return body.byteLength > FILE_LIMIT ? "too-large" : body;
}

/**
 * Sends `message` to a worker of its own, which is stopped when it answers, takes longer than
 * the time limit (answering `slow`), or is no longer wanted. The worker's answer is trusted to
 * be a `T`: both sides are this app's code.
 */
function inWorker<T>(
  worker: Worker,
  message: unknown,
  transfer: Transferable[],
  signal: AbortSignal,
  slow: T,
) {
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      stop();
      resolve(slow);
    }, WORKER_TIMEOUT);
    signal.addEventListener("abort", abort);
    worker.addEventListener("message", (event: MessageEvent<T>) => {
      stop();
      resolve(event.data);
    });
    worker.addEventListener("error", () => {
      stop();
      reject(loadFailed(0));
    });
    worker.postMessage(message, { transfer });
  });
}

export const OfficeLoad = { bytes, inWorker } as const;
