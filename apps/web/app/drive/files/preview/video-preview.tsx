import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { videoEndpoint } from "@/lib/video-preview";
import { needsConversion, playConverted } from "./video-stream";

// Safari on iPhone exposes only the managed variant.
const mediaSource = (
  host: typeof globalThis & { ManagedMediaSource?: typeof MediaSource },
) => host.MediaSource ?? host.ManagedMediaSource;

type Mode = "auto" | "original" | "local" | "server" | "failed";
type Resume = { time: number; playing: boolean; speed: number };

export default function VideoPreview({
  url,
  poster,
  native,
}: {
  url: string;
  poster?: string;
  native: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const resume = useRef<Resume>({ time: 0, playing: false, speed: 1 });
  const [mode, setMode] = useState<Mode>(native ? "auto" : "server");
  const [preparing, setPreparing] = useState(!native);
  const endpoint = videoEndpoint(url);
  const Source = mediaSource(globalThis);

  const compatible = mode === "local" || mode === "server";
  const failed = mode === "failed" || (compatible && !(endpoint && Source));

  function change(next: Mode) {
    const video = ref.current;
    if (video)
      resume.current = {
        time: video.readyState ? video.currentTime : resume.current.time,
        playing: video.readyState ? !video.paused : resume.current.playing,
        speed: video.playbackRate,
      };
    setPreparing(next === "local" || next === "server");
    setMode(next);
  }

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const controller = new AbortController();
    const { signal } = controller;
    let dispose: (() => void) | undefined;
    const { time, playing, speed } = resume.current;
    const ready = () => {
      setPreparing(false);
      video.playbackRate = speed;
      if (playing) void video.play().catch(() => setPreparing(false));
    };
    const fallback = () => {
      if (mode === "auto" && endpoint && Source)
        change(typeof VideoEncoder === "undefined" ? "server" : "local");
      else if (mode === "local") change("server");
      else setMode("failed");
    };
    video.addEventListener(
      "error",
      () => {
        if (video.error?.code === MediaError.MEDIA_ERR_NETWORK)
          setMode("failed");
        else fallback();
      },
      { signal },
    );
    video.addEventListener("canplay", ready, { signal, once: true });
    if (!compatible) {
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (time > 0) video.currentTime = time;
          if (mode !== "auto" || !endpoint || !Source) return;
          void needsConversion(url, signal)
            .then((convert) => {
              if (convert && !signal.aborted) fallback();
            })
            .catch(() => {
              // Metadata inspection is optional. The native player's error event still retries.
            });
        },
        { signal, once: true },
      );
      video.src = url;
    } else if (Source && endpoint) {
      video.disableRemotePlayback = true;
      dispose = playConverted(
        video,
        mode === "local" ? { original: url } : { endpoint },
        new Source(),
        time,
        () => setPreparing(false),
        fallback,
      );
    }
    return () => {
      controller.abort();
      dispose?.();
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.disableRemotePlayback = false;
    };
  }, [mode, url, compatible, endpoint, Source]);

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-md bg-black">
      {failed ? (
        <div
          role="alert"
          className="m-auto flex max-w-sm flex-col items-center gap-3 p-5 text-center text-sm text-white"
        >
          This video couldn’t be played here. Try opening the original in a
          video player.
          {native && (
            <Button variant="secondary" onClick={() => change("original")}>
              Try original
            </Button>
          )}
        </div>
      ) : (
        <>
          <video
            ref={ref}
            controls
            playsInline
            preload="metadata"
            poster={poster}
            className="peer min-h-0 w-full flex-1 object-contain"
          >
            <track kind="captions" />
          </video>
          {preparing && (
            <span
              role="status"
              className="pointer-events-none absolute inset-x-0 top-1/2 mx-auto grid size-11 -translate-y-1/2 place-items-center rounded-full bg-black/75 text-white"
            >
              <Spinner size={20} />
              <span className="sr-only">Preparing compatible video</span>
            </span>
          )}
          {native && endpoint && Source && (
            <Button
              variant="ghost"
              size="sm"
              className="absolute right-3 top-3 bg-black/65 text-white hover:bg-black/85 hover:text-white peer-[:playing]:hidden"
              onClick={() => change(compatible ? "original" : "local")}
            >
              {compatible ? "Play original" : "Compatibility mode"}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
