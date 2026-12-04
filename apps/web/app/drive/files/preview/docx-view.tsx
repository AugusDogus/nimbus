import { DocxRender } from "./docx-render";
import { OfficeLoad } from "./office-load";
import type { OfficePackage } from "@nimbus/documents/office-package";
import { OfficeQuery, type OfficeResult } from "./office-query";

async function load(
  url: string,
  signal: AbortSignal,
): Promise<OfficeResult<string>> {
  const bytes = await OfficeLoad.bytes(url, signal);
  if (bytes === "too-large") return { type: "too-large" };
  const unpacked = await OfficeLoad.inWorker<OfficePackage>(
    new Worker(new URL("./docx-package.worker.ts", import.meta.url), {
      type: "module",
    }),
    bytes,
    [bytes.buffer],
    signal,
    { type: "too-large" },
  );
  if (unpacked.type !== "ready") return unpacked;
  try {
    return { type: "ready", value: await DocxRender.render(unpacked.files) };
  } catch {
    return { type: "damaged" };
  }
}

/** A Word document, drawn in the browser into a frame that runs and fetches nothing. */
export default function DocxView({ name, url }: { name: string; url: string }) {
  return (
    <OfficeQuery
      url={url}
      load={load}
      render={(html) => (
        <iframe
          title={`Preview of ${name}`}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={html}
          className="min-h-0 w-full flex-1 rounded-md border bg-muted"
        />
      )}
    />
  );
}
