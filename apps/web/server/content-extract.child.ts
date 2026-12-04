/**
 * Reads the text of untrusted office documents and spreadsheets, as a long-lived child process
 * the indexer's extractors (content-extractors.ts) start under prlimit and at low priority:
 * `bun content-extract.child.ts`. Each request is one JSON line on stdin naming a file (a
 * descriptor's /proc path) and its format; each reply is one JSON line on stdout, in order. It
 * exits when stdin closes. A hostile file can only crash, stall or exhaust this process, which
 * is then killed and replaced.
 */
import { DocumentText } from "@nimbus/documents/document-text";
import { SheetText } from "@nimbus/documents/sheet-text";
import { ContentExtractProtocol } from "./content-extract-protocol";

const out = Bun.stdout.writer();
const decoder = new TextDecoder();
let buffered = "";

for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
  if (buffered.length > ContentExtractProtocol.maxRequestChars) process.exit(3);
  for (
    let newline = buffered.indexOf("\n");
    newline >= 0;
    newline = buffered.indexOf("\n")
  ) {
    const request = ContentExtractProtocol.parseRequest(
      buffered.slice(0, newline),
    );
    buffered = buffered.slice(newline + 1);
    if (request === null) process.exit(3);
    let bytes: Uint8Array;
    try {
      bytes = await Bun.file(request.path).bytes();
    } catch (error) {
      void out.write(
        ContentExtractProtocol.reply({
          type: "failed",
          message: `The file could not be read: ${String(error)}`,
        }),
      );
      await out.flush();
      continue;
    }
    const read =
      request.format.reader === "sheet"
        ? SheetText.read(bytes, request.format.format, request.limit)
        : DocumentText.read(bytes, request.format.format, request.limit);
    void out.write(ContentExtractProtocol.reply(read));
    await out.flush();
  }
}
