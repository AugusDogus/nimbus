import { Outline, type OutlineFormat } from "@nimbus/documents/outline";

export type OutlineRequest = { bytes: Uint8Array; format: OutlineFormat };

addEventListener("message", (event: MessageEvent<OutlineRequest>) => {
  const result = Outline.read(event.data.bytes, event.data.format);
  const buffers =
    result.type === "ready"
      ? [
          ...new Set(
            Object.values(result.images).map((image) => image.bytes.buffer),
          ),
        ]
      : [];
  postMessage(result, { transfer: buffers });
});
