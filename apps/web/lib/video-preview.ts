/** 192 frames at 30 fps and 300 AAC packets at 48 kHz. */
export const segmentSeconds = 6.4;

export function videoEndpoint(preview: string) {
  const url = new URL(preview, "http://nimbus.invalid");
  const share = /^\/api\/share\/([^/]+)$/.exec(url.pathname)?.[1];
  const path = url.searchParams.get("path") ?? "";
  const endpoint = share
    ? `/api/share/${share}/video`
    : url.pathname === "/api/files/download"
      ? "/api/files/video"
      : null;
  return endpoint && `${endpoint}?${new URLSearchParams({ path })}`;
}
