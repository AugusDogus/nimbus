import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Unavailable } from "./file-preview";

/** An office file read for its preview, or why it could not be. */
export type OfficeResult<T> =
  | { type: "ready"; value: T }
  | { type: "too-large" }
  | { type: "encrypted" }
  | { type: "damaged" };

/** Loads an office file's preview, and shows it, its loading, or why it cannot be shown. */
export function OfficeQuery<T>({
  url,
  load,
  render,
}: {
  url: string;
  load: (url: string, signal: AbortSignal) => Promise<OfficeResult<T>>;
  render: (value: T) => ReactNode;
}) {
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
  if (result.type === "encrypted")
    return (
      <Unavailable>
        This document is protected with a password. Download it to open it on
        your device.
      </Unavailable>
    );
  if (result.type === "damaged")
    return (
      <Unavailable>
        This document could not be read. It may be damaged. Download it to open
        it on your device.
      </Unavailable>
    );
  return render(result.value);
}
