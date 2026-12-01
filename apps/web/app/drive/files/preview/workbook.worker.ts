import { Workbook } from "./workbook";

export type WorkbookRequest = { bytes: Uint8Array; zipped: boolean };

addEventListener("message", (event: MessageEvent<WorkbookRequest>) => {
  postMessage(Workbook.read(event.data.bytes, event.data.zipped));
});
