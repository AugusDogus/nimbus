// Tests only: an extraction process that never answers a file whose path has "hang" in it,
// exits for one with "crash", and otherwise answers with the path as the text.
import { ContentExtractProtocol } from "./content-extract-protocol";

const decoder = new TextDecoder();
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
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
    if (request.path.includes("crash")) process.exit(1);
    if (request.path.includes("hang")) await new Promise(() => {});
    process.stdout.write(
      ContentExtractProtocol.reply({
        type: "text",
        text: `${process.pid} ${request.path}`,
        partial: false,
      }),
    );
  }
}
