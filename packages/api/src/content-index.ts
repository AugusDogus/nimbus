/**
 * The words inside the drive's files, for finding files by what they say: an SQLite FTS5 word
 * index in a database file of its own, beside a zstd copy of each file's extracted text from
 * which result snippets are cut (content-query.ts).
 *
 * The index holds paths and text, never permissions: every search names the caller's readable
 * paths, which limit the matches before they are ranked, counted or paged, and callers check
 * each hit again before showing it. It is a cache of the files: deleting the database file
 * rebuilds it from them, which is also how a schema change upgrades it.
 *
 * One process writes (the indexer); searches read through their own read-only connection,
 * which WAL lets run while a batch is being written. The file is created readable by its owner
 * only, as it holds the text of every indexed file.
 */
import { Database, type Statement } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import type { Passage } from "./content-fusion";
import { ContentQuery, type ContentSnippet } from "./content-query";
import type { SearchScope } from "./search-index";

/** Bumped when the tables change; an index with another version is emptied and rebuilt. */
const SCHEMA_VERSION = 1;

/**
 * What came of reading a file's text: words to index (`text`, or `partial` when it was cut), or
 * why there are none. Failures are kept with the file's version, so a file is read again only
 * once it changes or the readers improve (`extractor`).
 */
export type ContentState =
  | "text"
  | "partial"
  | "too-large"
  | "encrypted"
  | "damaged"
  | "timeout"
  | "failed";

/** A file as the index last read it. `mtimeMs` and `size` say which version that was. */
export type ContentDoc = {
  id: number;
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  extractor: number;
  state: ContentState;
};

/** One file's text to store, replacing what the index held for its path. */
export type ContentWrite = Omit<ContentDoc, "id"> & { text: string };

export type ContentHit = { id: number; path: string };

/** Where a search looks: inside `root` ("" for the whole drive), within the caller's `scope`. */
export type ContentFilter = { root: string; scope: SearchScope };

const states: ReadonlySet<string> = new Set<ContentState>([
  "text",
  "partial",
  "too-large",
  "encrypted",
  "damaged",
  "timeout",
  "failed",
]);

const isState = (value: string): value is ContentState => states.has(value);

const schema = [
  `CREATE TABLE IF NOT EXISTS content_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS content_doc (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    dev INTEGER NOT NULL,
    ino INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    extractor INTEGER NOT NULL,
    state TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS content_doc_identity ON content_doc (ino, dev)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(
    text, content = '', contentless_delete = 1,
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS content_text (id INTEGER PRIMARY KEY, z BLOB NOT NULL)`,
];

const tables = ["content_meta", "content_doc", "content_fts", "content_text"];

type DocRow = {
  id: number;
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtime_ms: number;
  extractor: number;
  state: string;
};

function toDoc(row: DocRow): ContentDoc {
  if (!isState(row.state))
    throw new Error(
      `The content index holds an unknown state "${row.state}" for ${row.path}. Delete the content index file to rebuild it; files are unaffected.`,
    );
  return {
    id: row.id,
    path: row.path,
    dev: row.dev,
    ino: row.ino,
    size: row.size,
    mtimeMs: row.mtime_ms,
    extractor: row.extractor,
    state: row.state,
  };
}

/**
 * SQL matching `path` at or under each of `paths`, with its parameters. Every descendant of
 * `a/b` sorts in [`a/b/`, `a/b0`) because "0" follows "/", so each is two range comparisons on
 * the path index, and wildcard characters in names stay literal. "" is the whole drive.
 */
function under(paths: readonly string[], params: string[]) {
  if (paths.includes("")) return "1";
  if (paths.length === 0) return "0";
  return `(${paths
    .map((path) => {
      params.push(path, `${path}/`, `${path}0`);
      return `(d.path = ? OR (d.path >= ? AND d.path < ?))`;
    })
    .join(" OR ")})`;
}

function filterSql(filter: ContentFilter, params: string[]) {
  const root = under([filter.root], params);
  const scope =
    filter.scope.type === "all" ? "1" : under(filter.scope.paths, params);
  return `${root} AND ${scope}`;
}

export const ContentFilter = {
  /**
   * SQL limiting `content_doc d` to the filter, its parameters pushed onto `params`. Other
   * stores over the same files (content-vectors.ts) attach this index and filter with it.
   */
  sql: filterSql,
  /** Whether the filter admits every file, so a scan needs no list of the files it may see. */
  everything: (filter: ContentFilter) =>
    filter.root === "" && filter.scope.type === "all",
} as const;

/** Text compressed as stored, and back. */
const compress = (text: string) =>
  Bun.zstdCompressSync(Buffer.from(text), { level: 3 });
const decoder = new TextDecoder();
const decompress = (z: Uint8Array) => decoder.decode(Bun.zstdDecompressSync(z));

/** Create the file readable by its owner only before SQLite opens it. */
function createPrivate(file: string) {
  if (!existsSync(file)) closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
}

function pragmas(db: Database) {
  db.run("PRAGMA journal_mode = WAL");
  // A cache of the files: a commit lost to a power cut is read again, so no fsync per commit.
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA cache_size = -16384");
  db.run("PRAGMA busy_timeout = 5000");
}

/** The indexer's connection: the only one that writes. */
function openWriter(file: string) {
  createPrivate(file);
  const db = new Database(file, { create: true, strict: true });
  pragmas(db);
  db.run(schema[0] ?? "");
  const version = db
    .query<{ value: string }, [string]>(
      "SELECT value FROM content_meta WHERE key = ?",
    )
    .get("schema")?.value;
  if (version !== String(SCHEMA_VERSION)) {
    db.transaction(() => {
      for (const table of tables) db.run(`DROP TABLE IF EXISTS ${table}`);
      for (const statement of schema) db.run(statement);
      db.query("INSERT INTO content_meta (key, value) VALUES (?, ?)").run(
        "schema",
        String(SCHEMA_VERSION),
      );
    })();
    db.run("VACUUM");
  }

  const byPath = db.query<DocRow, [string]>(
    "SELECT * FROM content_doc WHERE path = ?",
  );
  const byIdentity = db.query<DocRow, [number, number]>(
    "SELECT * FROM content_doc WHERE ino = ? AND dev = ?",
  );
  const insertDoc = db.query<
    { id: number },
    [string, number, number, number, number, number, string]
  >(
    `INSERT INTO content_doc (path, dev, ino, size, mtime_ms, extractor, state)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  );
  const updateDoc = db.query(
    `UPDATE content_doc SET dev = ?, ino = ?, size = ?, mtime_ms = ?, extractor = ?, state = ?
     WHERE id = ?`,
  );
  const deleteWords = db.query("DELETE FROM content_fts WHERE rowid = ?");
  const insertWords = db.query(
    "INSERT INTO content_fts (rowid, text) VALUES (?, ?)",
  );
  const deleteText = db.query("DELETE FROM content_text WHERE id = ?");
  const insertText = db.query("INSERT INTO content_text (id, z) VALUES (?, ?)");
  const atOrUnder = db.query<{ id: number }, [string, string, string]>(
    "SELECT id FROM content_doc WHERE path = ? OR (path >= ? AND path < ?)",
  );
  const deleteDoc = db.query("DELETE FROM content_doc WHERE id = ?");
  const relocateDocs = db.query(
    `UPDATE content_doc SET path = ? || substr(path, length(?) + 1)
     WHERE path = ? OR (path >= ? AND path < ?)`,
  );
  const getMeta = db.query<{ value: string }, [string]>(
    "SELECT value FROM content_meta WHERE key = ?",
  );
  const textOf = db.query<{ z: Uint8Array }, [number]>(
    "SELECT z FROM content_text WHERE id = ?",
  );
  const setMeta = db.query(
    "INSERT INTO content_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  );

  const forget = (id: number) => {
    deleteWords.run(id);
    deleteText.run(id);
    deleteDoc.run(id);
  };
  const removeUnder = (path: string) => {
    const ids = atOrUnder.all(path, `${path}/`, `${path}0`);
    for (const { id } of ids) forget(id);
    return ids.length;
  };
  const write = db.transaction((entries: readonly ContentWrite[]) => {
    for (const entry of entries) {
      const existing = byPath.get(entry.path);
      let id: number;
      if (existing) {
        id = existing.id;
        deleteWords.run(id);
        deleteText.run(id);
        updateDoc.run(
          entry.dev,
          entry.ino,
          entry.size,
          entry.mtimeMs,
          entry.extractor,
          entry.state,
          id,
        );
      } else {
        const inserted = insertDoc.get(
          entry.path,
          entry.dev,
          entry.ino,
          entry.size,
          entry.mtimeMs,
          entry.extractor,
          entry.state,
        );
        if (!inserted)
          throw new Error(
            `The content index did not return an id for ${entry.path}. Nothing in this batch was stored; it is read again later.`,
          );
        id = inserted.id;
      }
      if (entry.text !== "") {
        insertWords.run(id, entry.text);
        insertText.run(id, compress(entry.text));
      }
    }
  });
  const remove = db.transaction((paths: readonly string[]) => {
    let removed = 0;
    for (const path of paths) removed += removeUnder(path);
    return removed;
  });
  const relocate = db.transaction((from: string, to: string) => {
    // Rows left at the destination belong to files that were replaced there.
    removeUnder(to);
    return relocateDocs.run(to, from, from, `${from}/`, `${from}0`).changes;
  });

  return {
    /** The file as last read at `path`, or null when it was never read. */
    get: (path: string) => {
      const row = byPath.get(path);
      return row ? toDoc(row) : null;
    },
    /** Files last read as the one with this device and inode, to follow a rename. */
    withIdentity: (dev: number, ino: number) =>
      byIdentity.all(ino, dev).map(toDoc),
    /** Store each file's text in one transaction, replacing what its path held. */
    write: (entries: readonly ContentWrite[]) => write(entries),
    /** Forget each path and everything under it; returns how many files were forgotten. */
    remove: (paths: readonly string[]) => remove(paths),
    /** Files at or under `from` are now at `to`: their text stays, only paths change. */
    relocate: (from: string, to: string): number => relocate(from, to),
    /** Every indexed path, in order, to find files that went while nobody watched. */
    paths: () =>
      db
        .query<{ path: string }, []>(
          "SELECT path FROM content_doc ORDER BY path",
        )
        .all()
        .map((row) => row.path),
    /** The text stored for the file `id`, or null when it has none (or is no longer indexed). */
    text: (id: number) => {
      const row = textOf.get(id);
      return row ? decompress(row.z) : null;
    },
    meta: (key: string) => getMeta.get(key)?.value ?? null,
    setMeta: (key: string, value: string) => void setMeta.run(key, value),
    /** Merge the word index's segments, after a crawl, so searches read fewer of them. */
    optimize: () =>
      void db.run("INSERT INTO content_fts (content_fts) VALUES ('optimize')"),
    close: () => db.close(),
  };
}

export type ContentIndexWriter = ReturnType<typeof openWriter>;

/**
 * A word more than this share of the files with text have tells nothing about which to show:
 * searches for any of the words leave it out (ContentQuery.matchAny).
 */
const COMMON_SHARE = 0.5;

/** The meta key set once the first crawl has read every file. */
export const CRAWLED_KEY = "crawled";

/**
 * A search connection, or null while the indexer has not created the file yet. It never
 * writes: an index being rebuilt answers from what it holds so far.
 */
function openReader(file: string) {
  if (!existsSync(file)) return null;
  const db = new Database(file, { readonly: true, strict: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA cache_size = -16384");
  const ready = () =>
    db
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('content_meta', 'content_doc', 'content_fts', 'content_text')",
      )
      .get()?.n === tables.length;
  const statement = <Row>(sql: string): Statement<Row, string[]> =>
    db.query<Row, string[]>(sql);
  /** The query's words, as typed, that more than `COMMON_SHARE` of the files with text have. */
  const common = (query: ContentQuery) => {
    // The word index's terms with how many files have each, in the connection's own temporary
    // schema, as it cannot write the file.
    db.run(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.content_vocab USING fts5vocab(main, content_fts, row)",
    );
    const files =
      db
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM content_doc WHERE state IN ('text', 'partial')",
        )
        .get()?.n ?? 0;
    const lookup = db.query<{ doc: number }, [string]>(
      "SELECT doc FROM temp.content_vocab WHERE term = ?",
    );
    const isCommon = (term: string) =>
      (lookup.get(term)?.doc ?? 0) > files * COMMON_SHARE;
    // The index drops the accents of some scripts and keeps those of others.
    return new Set(
      query.words
        .filter(({ folded, typed }) => isCommon(folded) || isCommon(typed))
        .map(({ typed }) => typed),
    );
  };
  const any = (query: ContentQuery) =>
    ContentQuery.matchAny(query, common(query));

  return {
    /**
     * Files whose text has every word of `query` (or, with `words: "any"`, any of its words that
     * are not in most files), inside `filter`, best first by BM25, and how many there are there
     * in all. The filter applies before ranking, counting and paging.
     */
    search(
      query: ContentQuery,
      filter: ContentFilter,
      limit: number,
      offset: number,
      words: "all" | "any" = "all",
    ): { hits: ContentHit[]; total: number } {
      if (!ready()) return { hits: [], total: 0 };
      const params: string[] = [
        words === "all" ? ContentQuery.match(query) : any(query),
      ];
      const where = `content_fts MATCH ? AND ${filterSql(filter, params)}`;
      const from =
        "FROM content_fts JOIN content_doc d ON d.id = content_fts.rowid";
      const total =
        statement<{ n: number }>(
          `SELECT count(*) AS n ${from} WHERE ${where}`,
        ).get(...params)?.n ?? 0;
      if (total <= offset) return { hits: [], total };
      const hits = statement<ContentHit>(
        `SELECT d.id AS id, d.path AS path ${from} WHERE ${where}
         ORDER BY bm25(content_fts), d.id LIMIT ${Math.trunc(limit)} OFFSET ${Math.trunc(offset)}`,
      ).all(...params);
      return { hits, total };
    },
    /** Which of the files `ids` have any word of `query`, common words aside as in `search`. */
    matching(query: ContentQuery, ids: readonly number[]): Set<number> {
      if (!ready() || ids.length === 0) return new Set();
      const found = db
        .query<{ id: number }, (string | number)[]>(
          `SELECT rowid AS id FROM content_fts WHERE content_fts MATCH ? AND rowid IN (${ids.map(() => "?").join(", ")})`,
        )
        .all(any(query), ...ids);
      return new Set(found.map((row) => row.id));
    },
    /**
     * The snippet of the file `id` for `query`, from its whole text or from one `passage` of it,
     * or null when that id is no longer the file at `path` (it was read again or moved since the
     * search found it). A passage's offsets are for the text the vectors were made from, which
     * the search checked is the text stored.
     */
    snippet(
      id: number,
      path: string,
      query: ContentQuery,
      passage: Passage | null = null,
    ): ContentSnippet | null {
      if (!ready()) return null;
      const row = db
        .query<{ z: Uint8Array }, [number, string]>(
          "SELECT t.z AS z FROM content_text t JOIN content_doc d ON d.id = t.id WHERE t.id = ? AND d.path = ?",
        )
        .get(id, path);
      if (!row) return null;
      const text = decompress(row.z);
      if (passage === null) return ContentQuery.snippet(text, query);
      const cut = ContentQuery.snippet(
        text.slice(passage.start, passage.end),
        query,
      );
      // A passage inside the text is marked as cut where it is.
      const before = passage.start > 0 && !cut.text.startsWith("…");
      const after = passage.end < text.length && !cut.text.endsWith("…");
      return {
        text: `${before ? "…" : ""}${cut.text}${after ? "…" : ""}`,
        ranges: before
          ? cut.ranges.map(([from, to]) => [from + 1, to + 1])
          : cut.ranges,
      };
    },
    /** Whether the first crawl has read every file, so a search misses none. */
    crawled: () =>
      ready() &&
      db
        .query<{ value: string }, [string]>(
          "SELECT value FROM content_meta WHERE key = ?",
        )
        .get(CRAWLED_KEY)?.value === "1",
    close: () => db.close(),
  };
}

export type ContentIndexReader = NonNullable<ReturnType<typeof openReader>>;

export const ContentIndex = { openWriter, openReader } as const;
