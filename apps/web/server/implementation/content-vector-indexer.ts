import type { VectorDoc, VectorWrite } from "@nimbus/api/content-vectors";
import * as Effect from "effect/Effect";
import type { Embedded, EmbeddedPassages } from "../content-embedder";
import type { VectorIndexerOptions } from "../content-vector-indexer";
import type { IndexingFailure } from "../contracts/content-indexing";
import * as Loop from "./content-index-loop";

type VectorHost = Omit<VectorIndexerOptions, "embedder"> & {
  embedder: {
    documents: (
      texts: readonly { id: number; text: string }[],
      ms: number,
    ) => Effect.Effect<Embedded<EmbeddedPassages[]>, IndexingFailure>;
  };
  error: (cause: unknown) => void;
};

const KNOWN_TEXT = { id: 0, text: "test" };

type Text = { doc: VectorDoc; text: string };

export const make = Effect.fn("VectorIndexer.make")(function* ({
  content,
  vectors,
  embedder,
  batchDocs = 32,
  batchChars = 64 * 1024,
  timeoutMs = (chars) => 60_000 + chars / 10,
  retryMs = 10 * 60_000,
  report = () => {},
  failed = () => {},
  error,
}: VectorHost) {
  const control = yield* Loop.make();
  let done = 0;
  let since = 0;

  function requests(texts: Text[]) {
    const out: Text[][] = [];
    let current: Text[] = [];
    let size = 0;
    for (const each of texts) {
      if (current.length > 0 && size + each.text.length > batchChars) {
        out.push(current);
        current = [];
        size = 0;
      }
      current.push(each);
      size += each.text.length;
    }
    if (current.length > 0) out.push(current);
    return out;
  }

  const embed = Effect.fn("VectorIndexer.embed")(function* (
    request: Text[],
  ): Effect.fn.Return<boolean, IndexingFailure> {
    if (!(yield* control.ready())) return false;
    const chars = request.reduce((sum, each) => sum + each.text.length, 0);
    const result = yield* embedder.documents(
      request.map((each) => ({ id: each.doc.id, text: each.text })),
      timeoutMs(chars),
    );
    if (control.stopped()) return false;
    if (result.type === "done") {
      const writes: VectorWrite[] = request.map((each, index) => ({
        doc: each.doc,
        type: "chunks",
        chunks: result.value[index]?.chunks ?? [],
      }));
      yield* Loop.operation(() => vectors.write(writes));
      done += request.length;
      return true;
    }
    if (request.length > 1) {
      for (const each of request) if (!(yield* embed([each]))) return false;
      return true;
    }
    const probe = yield* embedder.documents(
      [KNOWN_TEXT],
      timeoutMs(KNOWN_TEXT.text.length),
    );
    if (control.stopped()) return false;
    if (probe.type !== "done") {
      failed(
        `Neither ${request[0]?.doc.path} nor a short test text could be embedded, the test with: ${probe.message}. Search by meaning keeps what it has, and words still find every file; embedding tries again in ${Math.round(retryMs / 60_000)} minutes`,
      );
      yield* control.backoff(retryMs);
      return false;
    }
    yield* Loop.operation(() =>
      vectors.write(request.map((each) => ({ doc: each.doc, type: "failed" }))),
    );
    done++;
    return true;
  });

  const pendingTexts = Loop.operation(() => {
    const pending = vectors.pending(batchDocs);
    if (pending.length === 0) {
      vectors.prune();
      if (done > 0)
        report({
          files: done,
          chunks: vectors.chunks(),
          elapsedMs: control.now() - since,
        });
      done = 0;
      return [];
    }
    if (done === 0) since = control.now();
    // external: SQLite row versions and their text must be read in the same turn.
    return pending.map((doc) => ({ doc, text: content.text(doc.id) ?? "" }));
  });

  const pass = Effect.fn("VectorIndexer.pass")(function* () {
    const texts = yield* pendingTexts;
    if (texts.length === 0) return yield* control.idle(60_000);
    for (const request of requests(texts)) {
      if (!(yield* embed(request))) break;
    }
  });

  return {
    run: control.run(pass(), error),
    nudge: control.nudge,
    pause: control.pause,
    stop: control.stop,
  };
});
