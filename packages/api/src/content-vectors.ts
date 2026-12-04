/**
 * What the text inside the drive's files means, for finding files by meaning as well as by their
 * words: each indexed file's text (content-index.ts) cut into passages, each passage's embedding
 * a unit vector in a sqlite-vec `vec0` table, in a database file of its own beside the content
 * index.
 *
 * A projection of the content index, kept apart from it: the extension it needs loads only here,
 * so the word index works where it cannot; deleting the file re-embeds every file without
 * reading any of them again; and a new model or passage cutter empties it (`VectorModel.id`).
 * Each file's vectors carry the version of the file they were made from (device, inode, size,
 * modification time and extractor, as the content index holds it), and count only while the
 * content index still holds that version: a file read again is embedded again, and its old
 * passages are never shown.
 *
 * Both connections attach the content index: the writer to find files whose vectors are missing
 * or stale, searches to limit passages to the caller's readable paths before the nearest are
 * chosen (`ContentFilter`), never after, so a page is never short of what the caller may see.
 * The file is created readable by its owner only, as embeddings say what the files say.
 */
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { ContentFilter } from "./content-index";

/** Bumped when the tables change; a store with another version is emptied and rebuilt. */
const SCHEMA_VERSION = 1;

/** The model vectors come from: `id` names it and its passage cutter, as stored with them. */
export type VectorModel = { id: string; dimensions: number };

/** A file as the content index holds it, whose text is to be embedded. */
export type VectorDoc = {
  id: number;
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  extractor: number;
};

/** A passage of a file's text, `start` to `end` in its characters, and its unit vector. */
export type VectorChunk = { start: number; end: number; vector: Float32Array };

/** What embedding a file gave: its passages, or that it failed (it is tried again once it changes). */
export type VectorWrite =
  | { doc: VectorDoc; type: "chunks"; chunks: VectorChunk[] }
  | { doc: VectorDoc; type: "failed" };

/** A passage near a query, in a file the filter admits; `similarity` is its cosine, -1 to 1. */
export type VectorHit = {
  doc: number;
  path: string;
  start: number;
  end: number;
  similarity: number;
};

const tables = ["vec_meta", "vec_doc", "vec_chunk", "vec_embedding"];

const schema = (dimensions: number) => [
  `CREATE TABLE IF NOT EXISTS vec_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS vec_doc (
    id INTEGER PRIMARY KEY,
    dev INTEGER NOT NULL,
    ino INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    extractor INTEGER NOT NULL,
    state TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vec_chunk (
    id INTEGER PRIMARY KEY,
    doc INTEGER NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS vec_chunk_doc ON vec_chunk (doc)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS vec_embedding USING vec0(embedding float[${Math.trunc(dimensions)}])`,
];

/** The vectors of `e` were made from the version of the file `d` the content index holds now. */
const current = `e.dev = d.dev AND e.ino = d.ino AND e.size = d.size AND e.mtime_ms = d.mtime_ms AND e.extractor = d.extractor`;
const hasText = `d.state IN ('text', 'partial')`;

/** The model and schema stamp a store must carry to be used with `model`. */
const stamp = (model: VectorModel) =>
  `${SCHEMA_VERSION}:${model.dimensions}:${model.id}`;

/** Create the file readable by its owner only before SQLite opens it. */
function createPrivate(file: string) {
  if (!existsSync(file)) closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
}

type Paths = {
  /** The vectors' database file. */
  file: string;
  /** The content index's database file, attached as `content`. */
  contentIndex: string;
  /** The sqlite-vec extension (semantic-assets.ts). */
  extension: string;
};

/** The embedder's connection: the only one that writes. */
function openWriter(
  { file, contentIndex, extension }: Paths,
  model: VectorModel,
) {
  createPrivate(file);
  const db = new Database(file, { create: true, strict: true });
  try {
    db.loadExtension(extension);
    db.run("PRAGMA journal_mode = WAL");
    // Rebuildable from the content index: a commit lost to a power cut is embedded again.
    db.run("PRAGMA synchronous = NORMAL");
    db.run("PRAGMA busy_timeout = 5000");
    db.query("ATTACH DATABASE ? AS content").run(contentIndex);
    db.run(schema(model.dimensions)[0] ?? "");
    const stored = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM vec_meta WHERE key = ?",
      )
      .get("model")?.value;
    if (stored !== stamp(model)) {
      db.transaction(() => {
        for (const table of [...tables].reverse())
          db.run(`DROP TABLE IF EXISTS ${table}`);
        for (const statement of schema(model.dimensions)) db.run(statement);
        db.query("INSERT INTO vec_meta (key, value) VALUES (?, ?)").run(
          "model",
          stamp(model),
        );
      })();
      db.run("VACUUM main");
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const pending = db.query<
    {
      id: number;
      path: string;
      dev: number;
      ino: number;
      size: number;
      mtime_ms: number;
      extractor: number;
    },
    [number]
  >(
    `SELECT d.id, d.path, d.dev, d.ino, d.size, d.mtime_ms, d.extractor
     FROM content.content_doc d LEFT JOIN vec_doc e ON e.id = d.id
     WHERE ${hasText} AND (e.id IS NULL OR NOT (${current}))
     ORDER BY d.id LIMIT ?`,
  );
  const chunksOf = db.query<{ id: number }, [number]>(
    "SELECT id FROM vec_chunk WHERE doc = ?",
  );
  const deleteEmbedding = db.query("DELETE FROM vec_embedding WHERE rowid = ?");
  const deleteChunks = db.query("DELETE FROM vec_chunk WHERE doc = ?");
  const deleteDoc = db.query("DELETE FROM vec_doc WHERE id = ?");
  const insertChunk = db.query<{ id: number }, [number, number, number]>(
    "INSERT INTO vec_chunk (doc, start, end) VALUES (?, ?, ?) RETURNING id",
  );
  const insertEmbedding = db.query(
    "INSERT INTO vec_embedding (rowid, embedding) VALUES (?, ?)",
  );
  const upsertDoc = db.query(
    `INSERT INTO vec_doc (id, dev, ino, size, mtime_ms, extractor, state) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET dev = excluded.dev, ino = excluded.ino, size = excluded.size,
       mtime_ms = excluded.mtime_ms, extractor = excluded.extractor, state = excluded.state`,
  );
  const orphans = db.query<{ id: number }, []>(
    `SELECT e.id FROM vec_doc e LEFT JOIN content.content_doc d ON d.id = e.id
     WHERE d.id IS NULL OR NOT (${hasText})`,
  );

  const forget = (doc: number) => {
    for (const { id } of chunksOf.all(doc)) deleteEmbedding.run(id);
    deleteChunks.run(doc);
  };
  const write = db.transaction((entries: readonly VectorWrite[]) => {
    for (const entry of entries) {
      const { doc } = entry;
      forget(doc.id);
      upsertDoc.run(
        doc.id,
        doc.dev,
        doc.ino,
        doc.size,
        doc.mtimeMs,
        doc.extractor,
        entry.type === "chunks" ? "embedded" : "failed",
      );
      if (entry.type === "failed") continue;
      for (const chunk of entry.chunks) {
        if (chunk.vector.length !== model.dimensions)
          throw new Error(
            `A passage of ${doc.path} has ${chunk.vector.length} dimensions where the model gives ${model.dimensions}. Nothing in this batch was stored; it is embedded again later.`,
          );
        const inserted = insertChunk.get(doc.id, chunk.start, chunk.end);
        if (!inserted)
          throw new Error(
            `The vector store did not return an id for a passage of ${doc.path}. Nothing in this batch was stored; it is embedded again later.`,
          );
        insertEmbedding.run(inserted.id, chunk.vector);
      }
    }
  });
  const prune = db.transaction(() => {
    const gone = orphans.all();
    for (const { id } of gone) {
      forget(id);
      deleteDoc.run(id);
    }
    return gone.length;
  });

  return {
    /** Files with text whose vectors are missing or from another version, in index order. */
    pending: (limit: number): VectorDoc[] =>
      pending.all(Math.trunc(limit)).map((row) => ({
        id: row.id,
        path: row.path,
        dev: row.dev,
        ino: row.ino,
        size: row.size,
        mtimeMs: row.mtime_ms,
        extractor: row.extractor,
      })),
    /** Store each file's passages in one transaction, replacing what it had. */
    write: (entries: readonly VectorWrite[]) => write(entries),
    /** Forget files the content index no longer holds text for; returns how many. */
    prune: (): number => prune(),
    /** How many passages are stored. */
    chunks: () =>
      db.query<{ n: number }, []>("SELECT count(*) AS n FROM vec_chunk").get()
        ?.n ?? 0,
    close: () => db.close(),
  };
}

export type ContentVectorsWriter = ReturnType<typeof openWriter>;

/**
 * A search connection, or null while the embedder has not created the file yet. It never
 * writes, and maps the file into memory, so scans read it from the page cache.
 */
function openReader(
  { file, contentIndex, extension }: Paths,
  model: VectorModel,
) {
  if (!existsSync(file) || !existsSync(contentIndex)) return null;
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.loadExtension(extension);
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA mmap_size = 1073741824");
    db.query("ATTACH DATABASE ? AS content").run(contentIndex);
  } catch (error) {
    db.close();
    throw error;
  }
  const ready = () =>
    db
      .query<{ n: number }, []>(
        `SELECT count(*) AS n FROM sqlite_master WHERE name IN (${tables.map((name) => `'${name}'`).join(", ")})`,
      )
      .get()?.n === tables.length &&
    db
      .query<{ value: string }, [string]>(
        "SELECT value FROM vec_meta WHERE key = ?",
      )
      .get("model")?.value === stamp(model);

  return {
    /**
     * The `k` passages nearest `vector` among files inside `filter` whose vectors are current,
     * nearest first. The filter limits the passages scanned, before the nearest are chosen;
     * a filter that admits every file scans them all and drops stale passages after.
     */
    nearest(
      vector: Float32Array,
      filter: ContentFilter,
      k: number,
    ): VectorHit[] {
      if (!ready() || vector.length !== model.dimensions) return [];
      const params: (string | number | Float32Array)[] = [
        vector,
        Math.trunc(k),
      ];
      let allowed = "";
      if (!ContentFilter.everything(filter)) {
        const filterParams: string[] = [];
        const where = ContentFilter.sql(filter, filterParams);
        // From the files the filter admits (the path index), to their passages: never a scan
        // of every passage. CROSS JOIN keeps that order.
        allowed = `AND v.rowid IN (
          SELECT c.id FROM content.content_doc d CROSS JOIN vec_doc e ON e.id = d.id
          CROSS JOIN vec_chunk c ON c.doc = d.id
          WHERE ${where} AND ${hasText} AND ${current})`;
        params.push(...filterParams);
      }
      const rows = db
        .query<
          {
            doc: number;
            path: string;
            start: number;
            end: number;
            distance: number;
          },
          (string | number | Float32Array)[]
        >(
          `WITH near AS (
             SELECT v.rowid AS id, v.distance AS distance FROM vec_embedding v
             WHERE v.embedding MATCH ? AND v.k = ? ${allowed}
           )
           SELECT c.doc AS doc, d.path AS path, c.start AS start, c.end AS end, near.distance AS distance
           FROM near JOIN vec_chunk c ON c.id = near.id JOIN vec_doc e ON e.id = c.doc
           JOIN content.content_doc d ON d.id = c.doc
           WHERE ${current} AND ${hasText}
           ORDER BY near.distance, c.id`,
        )
        .all(...params);
      // Unit vectors: squared L2 distance is 2 - 2 cos.
      return rows.map((row) => ({
        doc: row.doc,
        path: row.path,
        start: row.start,
        end: row.end,
        similarity: 1 - (row.distance * row.distance) / 2,
      }));
    },
    close: () => db.close(),
  };
}

export type ContentVectorsReader = NonNullable<ReturnType<typeof openReader>>;

export const ContentVectors = { openWriter, openReader } as const;
