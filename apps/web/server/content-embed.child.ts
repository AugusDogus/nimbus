/**
 * Embeds text with the local model, as a long-lived child process that content-embedder.ts
 * starts under prlimit: `bun content-embed.child.ts <model.onnx> <vocab.txt> <threads>`. Each
 * request is one JSON line on stdin; each reply one JSON line on stdout, in order. It exits when
 * stdin closes. Nothing leaves the machine: the model is a file, and ONNX Runtime runs it here.
 *
 * Files' text is cut into passages (content-chunks.ts) and embedded in batches of 16, shortest
 * passages together so little is padding. Each vector is the mean of the model's token outputs,
 * as the model was trained, scaled to unit length.
 */
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-node";
import { Chunks, type Chunk } from "./content-chunks";
import {
  ContentEmbedProtocol,
  DIMENSIONS,
  type EmbedReply,
  type EmbedRequest,
} from "./content-embed-protocol";
import { WordPiece } from "./content-wordpiece";

const BATCH = 16;

const [modelFile = "", vocabFile = "", threadsArg = "1"] =
  process.argv.slice(2);
const threads = Math.max(1, Math.min(16, Math.trunc(Number(threadsArg)) || 1));

const tokenizer = WordPiece.fromVocab(readFileSync(vocabFile, "utf8"));
const session = await ort.InferenceSession.create(modelFile, {
  intraOpNumThreads: threads,
  interOpNumThreads: 1,
  executionMode: "sequential",
  graphOptimizationLevel: "all",
});

const tensor = (values: BigInt64Array, rows: number, columns: number) =>
  new ort.Tensor("int64", values, [rows, columns]);

/** Unit vectors of `inputs` (each the model's ids, markers included), in order. */
async function embed(inputs: readonly number[][]): Promise<Float32Array> {
  const out = new Float32Array(inputs.length * DIMENSIONS);
  const order = inputs
    .map((ids, index) => ({ ids, index }))
    .sort((a, b) => a.ids.length - b.ids.length);
  for (let from = 0; from < order.length; from += BATCH) {
    const batch = order.slice(from, from + BATCH);
    const width = Math.max(...batch.map((each) => each.ids.length));
    const ids = new BigInt64Array(batch.length * width);
    const mask = new BigInt64Array(batch.length * width);
    batch.forEach((each, row) => {
      each.ids.forEach((id, column) => {
        ids[row * width + column] = BigInt(id);
        mask[row * width + column] = 1n;
      });
    });
    const result = await session.run({
      input_ids: tensor(ids, batch.length, width),
      attention_mask: tensor(mask, batch.length, width),
      token_type_ids: tensor(
        new BigInt64Array(batch.length * width),
        batch.length,
        width,
      ),
    });
    const hidden = result.last_hidden_state?.data;
    if (!(hidden instanceof Float32Array))
      throw new Error(
        "The model gave no float32 last_hidden_state; it is not the pinned all-MiniLM-L6-v2.",
      );
    batch.forEach((each, row) => {
      const vector = out.subarray(
        each.index * DIMENSIONS,
        (each.index + 1) * DIMENSIONS,
      );
      for (let token = 0; token < each.ids.length; token++) {
        const at = (row * width + token) * DIMENSIONS;
        for (let i = 0; i < DIMENSIONS; i++) vector[i] += hidden[at + i] ?? 0;
      }
      let length = 0;
      for (const value of vector) length += value * value;
      length = Math.sqrt(length) || 1;
      for (let i = 0; i < DIMENSIONS; i++) vector[i] /= length;
    });
  }
  return out;
}

async function answer(request: EmbedRequest): Promise<EmbedReply> {
  if (request.type === "query")
    return {
      type: "query",
      vector: ContentEmbedProtocol.encode(
        await embed([Chunks.query(request.text, tokenizer)]),
      ),
    };
  const cut = request.documents.map((document) => ({
    id: document.id,
    chunks: Chunks.of(document.text, tokenizer),
  }));
  const vectors = await embed(
    cut.flatMap((document) => document.chunks.map((chunk) => chunk.ids)),
  );
  let at = 0;
  return {
    type: "documents",
    documents: cut.map((document) => {
      const own = vectors.subarray(
        at * DIMENSIONS,
        (at + document.chunks.length) * DIMENSIONS,
      );
      at += document.chunks.length;
      return {
        id: document.id,
        chunks: document.chunks.map(({ start, end }: Chunk) => ({
          start,
          end,
        })),
        vectors: ContentEmbedProtocol.encode(own),
      };
    }),
  };
}

const out = Bun.stdout.writer();
const decoder = new TextDecoder();
let buffered = "";

for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
  if (buffered.length > ContentEmbedProtocol.maxRequestChars) process.exit(3);
  for (
    let newline = buffered.indexOf("\n");
    newline >= 0;
    newline = buffered.indexOf("\n")
  ) {
    const request = ContentEmbedProtocol.parseRequest(
      buffered.slice(0, newline),
    );
    buffered = buffered.slice(newline + 1);
    if (request === null) process.exit(3);
    let reply: EmbedReply;
    try {
      reply = await answer(request);
    } catch (error) {
      reply = {
        type: "failed",
        message: `Embedding failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    void out.write(ContentEmbedProtocol.reply(reply));
    await out.flush();
  }
}
