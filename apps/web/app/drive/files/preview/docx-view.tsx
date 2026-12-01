import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import { DocxRender } from "./docx-render";
import { Unavailable } from "./file-preview";
import type { OfficePackage } from "./office-package";

type DocxPreview =
  | { type: "ready"; html: string }
  | { type: "too-large" }
  | { type: "damaged" };

/** The largest file previewed, and how long unpacking it may take. */
const FILE_LIMIT = 50 * 1024 * 1024;
const UNPACK_TIMEOUT = 20_000;

const loadFailed = (status: number) =>
  new Error(
    status === 404
      ? "This file no longer exists. Refresh the folder to see its current contents."
      : "The preview could not be loaded. The file is unchanged; download it to open it on your device.",
  );

/** Unpacks in a worker of its own, stopped when done, too slow, or no longer wanted. */
function unpack(bytes: Uint8Array, signal: AbortSignal) {
  const worker = new Worker(
    new URL("./office-package.worker.ts", import.meta.url),
    { type: "module" },
  );
  return new Promise<OfficePackage>((resolve, reject) => {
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
      resolve({ type: "too-large" });
    }, UNPACK_TIMEOUT);
    signal.addEventListener("abort", abort);
    worker.addEventListener("message", (event: MessageEvent<OfficePackage>) => {
      stop();
      resolve(event.data);
    });
    worker.addEventListener("error", () => {
      stop();
      reject(loadFailed(0));
    });
    worker.postMessage(bytes, { transfer: [bytes.buffer] });
  });
}

async function load(url: string, signal: AbortSignal): Promise<DocxPreview> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw loadFailed(response.status);
  if (Number(response.headers.get("content-length")) > FILE_LIMIT) {
    await response.body?.cancel();
    return { type: "too-large" };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > FILE_LIMIT) return { type: "too-large" };
  const unpacked = await unpack(bytes, signal);
  if (unpacked.type !== "ready") return unpacked;
  try {
    return { type: "ready", html: await DocxRender.render(unpacked.files) };
  } catch {
    return { type: "damaged" };
  }
}

/** A Word document, drawn in the browser into a frame that runs and fetches nothing. */
export default function DocxView({ name, url }: { name: string; url: string }) {
  const preview = useQuery({
    queryKey: ["office", url],
    queryFn: ({ signal }) => load(url, signal),
    staleTime: 0,
    gcTime: 0,
  });
  if (preview.isPending)
    return (
      <Skeleton
        aria-label="Loading preview"
        className="min-h-0 w-full flex-1 motion-reduce:animate-none"
      />
    );
  if (preview.isError)
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-md bg-muted p-6">
        <p role="alert" className="max-w-sm text-pretty text-center text-sm">
          {preview.error.message}
        </p>
      </div>
    );
  const result = preview.data;
  if (result.type === "too-large")
    return (
      <Unavailable>
        This document is too large to preview. Download it to open it on your
        device.
      </Unavailable>
    );
  if (result.type === "damaged")
    return (
      <Unavailable>
        This document could not be read. It may be damaged. Download it to open
        it on your device.
      </Unavailable>
    );
  return (
    <iframe
      title={`Preview of ${name}`}
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={result.html}
      className="min-h-0 w-full flex-1 rounded-md border bg-muted"
    />
  );
}
