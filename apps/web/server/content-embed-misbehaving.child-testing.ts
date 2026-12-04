// Tests only: an embedding process that never answers a query of "hang", exits for "crash",
// sends a vector of the wrong size for "short", and otherwise answers with a vector whose first
// value is its process id.
import { ContentEmbedProtocol, DIMENSIONS } from "./content-embed-protocol";

const decoder = new TextDecoder();
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
  for (
    let newline = buffered.indexOf("\n");
    newline >= 0;
    newline = buffered.indexOf("\n")
  ) {
    const request = ContentEmbedProtocol.parseRequest(
      buffered.slice(0, newline),
    );
    buffered = buffered.slice(newline + 1);
    if (request?.type !== "query") process.exit(3);
    if (request.text === "crash") process.exit(1);
    if (request.text === "hang") await new Promise(() => {});
    const vector = new Float32Array(request.text === "short" ? 3 : DIMENSIONS);
    vector[0] = process.pid;
    process.stdout.write(
      ContentEmbedProtocol.reply({
        type: "query",
        vector: ContentEmbedProtocol.encode(vector),
      }),
    );
  }
}
