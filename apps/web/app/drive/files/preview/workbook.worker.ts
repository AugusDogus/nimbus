import { Workbook } from "./workbook";

addEventListener("message", (event: MessageEvent<Uint8Array>) => {
  postMessage(Workbook.read(event.data));
});
