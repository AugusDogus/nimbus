/**
 * What the server reads out of a SQLite database for its preview: its tables with their row
 * counts, and the first rows of one table. Shared by the bounded reader process, the inspect
 * endpoints and the view, which loads this module only once a database is opened.
 */

/** A cell as shown: text cut to `limits.text` characters, null, or a blob's size. */
export type DatabaseCell = string | null | { blob: number };

export type DatabaseTable = {
  name: string;
  /** Rows counted, up to `limits.count`; null when counting failed or ran out of time. */
  rows: number | null;
  /** Whether the table holds more rows than were counted. */
  moreRows: boolean;
};

export type DatabaseListing =
  | { type: "tables"; tables: DatabaseTable[]; moreTables: boolean }
  /** Not a database this server can open, such as a damaged or encrypted one. */
  | { type: "unreadable" };

export type DatabaseRows =
  | {
      type: "rows";
      columns: string[];
      rows: DatabaseCell[][];
      moreRows: boolean;
      moreColumns: boolean;
    }
  | { type: "unreadable" };

const limits = {
  tables: 200,
  /** Rows counted per table: past this, a count says only "more". */
  count: 100_000,
  /** Time spent counting rows, across all tables, before the rest go uncounted. */
  countMs: 3_000,
  rows: 100,
  columns: 50,
  /** Characters of a cell's text. */
  text: 500,
} as const;

/*
 * Answers are checked by hand rather than with zod, as FileInspection's are: schema builders
 * used only here would be bundled with pages that load zod at startup.
 */
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null;
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseTable(value: unknown): DatabaseTable | null {
  if (!isFields(value)) return null;
  const { name, rows, moreRows } = value;
  return typeof name === "string" &&
    (rows === null || isCount(rows)) &&
    typeof moreRows === "boolean"
    ? { name, rows, moreRows }
    : null;
}

function parseListing(value: unknown): DatabaseListing | null {
  if (!isFields(value)) return null;
  if (value.type === "unreadable") return { type: "unreadable" };
  const { tables, moreTables } = value;
  if (
    value.type !== "tables" ||
    !Array.isArray(tables) ||
    typeof moreTables !== "boolean"
  )
    return null;
  const parsed: DatabaseTable[] = [];
  for (const table of tables) {
    const each = parseTable(table);
    if (each === null) return null;
    parsed.push(each);
  }
  return { type: "tables", tables: parsed, moreTables };
}

function parseCell(value: unknown): DatabaseCell | undefined {
  if (value === null || typeof value === "string") return value;
  if (isFields(value) && isCount(value.blob)) return { blob: value.blob };
  return undefined;
}

function parseRows(value: unknown): DatabaseRows | null {
  if (!isFields(value)) return null;
  if (value.type === "unreadable") return { type: "unreadable" };
  const { columns, rows, moreRows, moreColumns } = value;
  if (
    value.type !== "rows" ||
    !Array.isArray(columns) ||
    !columns.every((column): column is string => typeof column === "string") ||
    !Array.isArray(rows) ||
    typeof moreRows !== "boolean" ||
    typeof moreColumns !== "boolean"
  )
    return null;
  const parsed: DatabaseCell[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) return null;
    const cells: DatabaseCell[] = [];
    for (const cell of row) {
      const each = parseCell(cell);
      if (each === undefined) return null;
      cells.push(each);
    }
    parsed.push(cells);
  }
  return {
    type: "rows",
    columns,
    rows: parsed,
    moreRows,
    moreColumns,
  };
}

export const DatabaseContents = {
  limits,
  /** A table listing, checked; null when it is not one. */
  parseListing,
  /** A table's rows, checked; null when they are not. */
  parseRows,
} as const;
