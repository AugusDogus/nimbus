import { DocxBudget } from "./docx-budget";
import { OfficePackage } from "@nimbus/documents/office-package";

/**
 * A Word document's package, unpacked, and refused as too large when drawing it would cost
 * more than DocxBudget allows: the drawing runs on the page, where nothing can stop it.
 */
addEventListener("message", (event: MessageEvent<Uint8Array>) => {
  const unpacked = OfficePackage.read(event.data);
  const result: OfficePackage =
    unpacked.type === "ready" && !DocxBudget.fits(unpacked.files)
      ? { type: "too-large" }
      : unpacked;
  const buffers =
    result.type === "ready"
      ? [...new Set(Object.values(result.files).map((file) => file.buffer))]
      : [];
  postMessage(result, { transfer: buffers });
});
