/**
 * Reads a SQLite database for its preview, as a child process sqlite-contents.ts starts under
 * prlimit: `bun sqlite-read.child.ts <database path> tables` lists its tables with row counts,
 * and `... rows <table>` prints a table's first rows, as one line of JSON on stdout.
 *
 * The database is hostile. It is opened read-only and immutable, so SQLite takes no locks and
 * never creates a journal or WAL file beside it; with no writes, no schema SQL it trusts, a
 * bounded heap and no memory mapping. Only queries written here run: views and virtual tables,
 * whose SQL or modules the file chooses, are never read. Extensions cannot load (Bun leaves the
 * SQL function off). The parent bounds time, CPU, memory and output, and kills this process.
 */
import { Database, constants } from "bun:sqlite";
import {
  DatabaseContents,
  type DatabaseCell,
  type DatabaseListing,
  type DatabaseRows,
} from "../lib/database-contents";

const { limits } = DatabaseContents;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function open(path: string) {
  const db = new Database(
    `file:${path}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  for (const pragma of [
    "query_only = 1",
    "trusted_schema = 0",
    `hard_heap_limit = ${128 * 1024 * 1024}`,
    "mmap_size = 0",
    "cell_size_check = 1",
  ])
    db.run(`PRAGMA ${pragma}`);
  return db;
}

const isFields = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The database's own tables: not SQLite's, not views, not virtual tables, and not the shadow
 * tables a virtual table keeps its data in, as SQLite itself classifies each one. The pragma is
 * asked about one ordinary table at a time: asked about all, it would compile every view and
 * connect every virtual table to count their columns.
 */
function tableNames(db: Database, limit: number) {
  return db
    .query(
      `SELECT name FROM sqlite_schema AS listed
       WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND coalesce(sql, '') NOT LIKE 'CREATE VIRTUAL%'
         AND (SELECT type FROM pragma_table_list(listed.name)
              WHERE schema = 'main') = 'table'
       ORDER BY name LIMIT ?`,
    )
    .all(limit)
    .flatMap((row) =>
      isFields(row) && typeof row.name === "string" ? [row.name] : [],
    );
}

function tables(db: Database): DatabaseListing {
  const names = tableNames(db, limits.tables + 1);
  const started = performance.now();
  return {
    type: "tables",
    tables: names.slice(0, limits.tables).map((name) => {
      if (performance.now() - started > limits.countMs)
        return { name, rows: null, moreRows: false };
      try {
        const counted = db
          .query(
            `SELECT count(*) AS n FROM (SELECT 1 FROM ${quote(name)} LIMIT ${limits.count + 1})`,
          )
          .get();
        const rows = isFields(counted) ? Number(counted.n) : Number.NaN;
        if (!Number.isSafeInteger(rows))
          return { name, rows: null, moreRows: false };
        return {
          name,
          rows: Math.min(rows, limits.count),
          moreRows: rows > limits.count,
        };
      } catch {
        // A damaged table still leaves the others readable.
        return { name, rows: null, moreRows: false };
      }
    }),
    moreTables: names.length > limits.tables,
  };
}

/**
 * Each cell as its type and its text: a blob's length rather than its bytes, and text cut one
 * character past the limit, so a cut can be marked.
 */
const cellColumns = (column: string, index: number) => {
  const value = quote(column);
  return `typeof(${value}) AS t${index}, CASE typeof(${value}) WHEN 'blob' THEN length(${value}) WHEN 'null' THEN NULL ELSE substr(CAST(${value} AS TEXT), 1, ${limits.text + 1}) END AS v${index}`;
};

function cell(type: unknown, value: unknown): DatabaseCell {
  if (type === "null") return null;
  if (type === "blob") return { blob: Number(value) };
  const text = String(value);
  return text.length > limits.text ? `${text.slice(0, limits.text)}…` : text;
}

function rows(db: Database, table: string): DatabaseRows {
  // Only a table the listing offers: never a view or a virtual table by another name.
  if (!tableNames(db, limits.tables).includes(table))
    return { type: "unreadable" };
  const all = db
    .query("SELECT name FROM pragma_table_xinfo(?)")
    .all(table)
    .flatMap((row) =>
      isFields(row) && typeof row.name === "string" ? [row.name] : [],
    );
  const columns = all.slice(0, limits.columns);
  if (columns.length === 0) return { type: "unreadable" };
  const found = db
    .query(
      `SELECT ${columns.map(cellColumns).join(", ")} FROM ${quote(table)} LIMIT ${limits.rows + 1}`,
    )
    .all();
  return {
    type: "rows",
    columns,
    rows: found
      .slice(0, limits.rows)
      .map((row) =>
        columns.map((_, index) =>
          isFields(row) ? cell(row[`t${index}`], row[`v${index}`]) : null,
        ),
      ),
    moreRows: found.length > limits.rows,
    moreColumns: all.length > limits.columns,
  };
}

const [path, mode, table] = process.argv.slice(2);
let answer: DatabaseListing | DatabaseRows;
try {
  if (path === undefined) throw new Error("No database path was given.");
  const db = open(path);
  answer =
    mode === "tables"
      ? tables(db)
      : mode === "rows" && table !== undefined
        ? rows(db, table)
        : { type: "unreadable" };
} catch {
  // Not a database, damaged, encrypted, or past the heap limit.
  answer = { type: "unreadable" };
}
process.stdout.write(`${JSON.stringify(answer)}\n`);
