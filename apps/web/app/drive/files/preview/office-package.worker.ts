import { OfficePackage } from "./office-package";

addEventListener("message", (event: MessageEvent<Uint8Array>) => {
  const result = OfficePackage.read(event.data);
  const buffers =
    result.type === "ready"
      ? [...new Set(Object.values(result.files).map((file) => file.buffer))]
      : [];
  postMessage(result, { transfer: buffers });
});
