import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { ByteSize } from "@/lib/byte-size";
import { Device } from "@/lib/device";
import { FileInspection } from "@/lib/file-inspection";
import { useLocalTime } from "@/lib/use-local-time";
import { HexDump } from "./hex-dump";
import { PreviewShape, TextFrameLoading } from "./preview-shape";

const [firstBytes, moreBytes] = FileInspection.headSizes;

const decode = (base64: string) =>
  Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

export function PreviewError({ message }: { message: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center rounded-md bg-muted p-6">
      <p role="alert" className="max-w-sm text-pretty text-center text-sm">
        {message}
      </p>
    </div>
  );
}

function Facts({ size, mtime }: { size: number; mtime: number }) {
  const modified = useLocalTime(mtime, "datetime");
  return (
    <p className="text-xs tabular-nums text-muted-foreground">
      {ByteSize.format(size)}
      {modified && ` · Modified ${modified}`}
    </p>
  );
}

/**
 * A file no browser shows: what it most likely is, from its first bytes and name, its size and
 * time, and those first bytes as a hex dump of real text, which Find in page searches. Media
 * that cannot play shows its poster frame instead of the bytes.
 */
export default function BinaryView({
  url,
  poster,
  media,
}: {
  url: string;
  /** A frame of a video, when the server could draw one. */
  poster?: string;
  /** Set for video or audio the browser cannot play: no hex view, a note to download. */
  media?: "video" | "audio";
}) {
  const endpoint = FileInspection.endpoint(url);
  const [bytes, setBytes] = useState<typeof firstBytes | typeof moreBytes>(
    firstBytes,
  );
  const [posterFailed, setPosterFailed] = useState(false);
  const narrow = Device.useNarrow();
  const head = useQuery({
    queryKey: ["inspect", "head", endpoint, bytes],
    queryFn: ({ signal }) =>
      endpoint === null
        ? Promise.reject(new Error("This file cannot be read here."))
        : FileInspection.head(endpoint, bytes, signal),
    staleTime: 0,
    gcTime: 0,
    // Showing more keeps the bytes already shown until the rest arrives.
    placeholderData: (previous) => previous,
  });
  const loaded = head.data?.type === "bytes" ? head.data : null;
  const decoded = useMemo(
    () =>
      loaded?.head === null || loaded === null ? null : decode(loaded.head),
    [loaded],
  );
  const dump = useMemo(
    () =>
      media === undefined && decoded !== null
        ? HexDump.lines(decoded, narrow ? 8 : 16).join("\n")
        : null,
    [decoded, media, narrow],
  );
  if (head.isPending) return <TextFrameLoading />;
  if (head.isError) return <PreviewError message={head.error.message} />;
  if (!loaded) return <PreviewError message="This file cannot be read here." />;
  const kind = loaded.label;
  const shown = decoded?.length ?? 0;
  const more = dump !== null && loaded.size > shown && bytes === firstBytes;
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {/* Media, or bytes a preview-only link does not send: the details alone, centred. */}
        {media !== undefined || dump === null ? (
          <div className="flex min-h-full flex-col items-center justify-center gap-3 p-6 text-center">
            {poster !== undefined && !posterFailed && (
              <img
                src={poster}
                alt=""
                decoding="async"
                onError={() => setPosterFailed(true)}
                className="max-h-64 max-w-full rounded-md object-contain"
              />
            )}
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium">{kind}</p>
              <Facts size={loaded.size} mtime={loaded.mtime} />
            </div>
            {media !== undefined && (
              <p className="max-w-sm text-pretty text-sm text-muted-foreground">
                Browsers cannot play this {media}. Download it to play it on
                your device.
              </p>
            )}
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-1 border-b px-4 py-3">
              <p className="text-sm font-medium">{kind}</p>
              <Facts size={loaded.size} mtime={loaded.mtime} />
            </div>
            {dump === "" ? (
              <p className="p-4 text-sm text-muted-foreground">
                This file is empty
              </p>
            ) : (
              <pre
                aria-label="Hex view"
                className="w-max p-4 font-mono text-xs leading-5"
              >
                {dump}
              </pre>
            )}
          </>
        )}
      </div>
      <div className={PreviewShape.actions}>
        {dump !== null && loaded.size > shown && (
          <p className="text-pretty">
            Showing the first {ByteSize.format(shown)}.
          </p>
        )}
        {more && (
          <Button
            className="ml-auto"
            variant="ghost"
            size="compact"
            loading={head.isFetching}
            onClick={() => setBytes(moreBytes)}
          >
            Show more
          </Button>
        )}
      </div>
    </>
  );
}
