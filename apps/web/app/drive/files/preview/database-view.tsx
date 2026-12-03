import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ByteSize } from "@/lib/byte-size";
import {
  DatabaseContents,
  type DatabaseCell,
  type DatabaseTable,
} from "@/lib/database-contents";
import { FileInspection } from "@/lib/file-inspection";
import BinaryView, { PreviewError } from "./binary-view";
import { PreviewShape, TextFrameLoading } from "./preview-shape";

const { limits } = DatabaseContents;

function Cell({ cell }: { cell: DatabaseCell }) {
  if (cell === null) return <span className="text-muted-foreground">NULL</span>;
  if (typeof cell === "string") return cell;
  return (
    <span className="text-muted-foreground">
      BLOB · {ByteSize.format(cell.blob)}
    </span>
  );
}

/** A table's first rows, as the server reads them. */
function Rows({ endpoint, table }: { endpoint: string; table: string }) {
  const rows = useQuery({
    queryKey: ["inspect", "table", endpoint, table],
    queryFn: ({ signal }) => FileInspection.table(endpoint, table, signal),
    staleTime: 0,
    gcTime: 0,
  });
  if (rows.isPending)
    return (
      <Skeleton
        aria-label="Loading preview"
        className="size-full rounded-none motion-reduce:animate-none"
      />
    );
  const data = rows.data;
  if (rows.isError || data?.type !== "table" || data.rows.type !== "rows")
    return (
      <p
        role="alert"
        className="flex h-full items-center justify-center p-6 text-center text-sm"
      >
        {rows.error?.message ?? "This table cannot be read."}
      </p>
    );
  const { columns, rows: found, moreRows, moreColumns } = data.rows;
  if (found.length === 0)
    return (
      <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        This table is empty
      </p>
    );
  return (
    <div>
      <table
        aria-label={table}
        className="w-max min-w-full border-collapse text-left text-sm"
      >
        <thead className="sticky top-0 z-10 bg-muted">
          <tr>
            {columns.map((column, index) => (
              <th
                key={index}
                scope="col"
                className="border-b px-3 py-1.5 text-xs font-medium text-muted-foreground"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {found.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-b border-border/60">
              {row.map((cell, index) => (
                <td
                  key={index}
                  className="max-w-96 truncate whitespace-pre px-3 py-1.5"
                >
                  <Cell cell={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(moreRows || moreColumns) && (
        <p className="p-3 text-xs text-muted-foreground">
          Showing the first{" "}
          {[
            moreRows && `${limits.rows} rows`,
            moreColumns && `${limits.columns} columns`,
          ]
            .filter(Boolean)
            .join(" and ")}
          . Download the file to see the rest.
        </p>
      )}
    </div>
  );
}

const rowCount = (table: DatabaseTable) =>
  table.rows === null
    ? null
    : `${table.rows.toLocaleString()}${table.moreRows ? "+" : ""}`;

function Tables({
  endpoint,
  tables,
  moreTables,
}: {
  endpoint: string;
  tables: DatabaseTable[];
  moreTables: boolean;
}) {
  // The first table with rows opens first: tables are listed by name, and empty ones are common.
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      tables.findIndex((table) => table.rows !== 0),
    ),
  );
  const table = tables[active];
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {table === undefined ? (
          <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
            This database has no tables
          </p>
        ) : (
          <Rows key={table.name} endpoint={endpoint} table={table.name} />
        )}
      </div>
      <div className={PreviewShape.actions}>
        {/* Plain buttons, as a workbook's sheets are: tabs would regroup startup code. */}
        {tables.length > 1 && (
          <div
            role="group"
            aria-label="Tables"
            className="flex max-w-full gap-1 overflow-x-auto"
          >
            {tables.map((each, index) => {
              const count = rowCount(each);
              return (
                <Button
                  key={each.name}
                  variant="ghost"
                  size="compact"
                  active={index === active}
                  aria-pressed={index === active}
                  onClick={() => setActive(index)}
                >
                  {each.name}
                  {count !== null && (
                    <span className="ml-1.5 text-muted-foreground tabular-nums">
                      {count}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
        )}
        {tables.length === 1 && table !== undefined && (
          <p className="tabular-nums">
            {table.name}
            {rowCount(table) !== null && ` · ${rowCount(table)} rows`}
          </p>
        )}
        {moreTables && <p>Showing the first {limits.tables} tables.</p>}
      </div>
    </>
  );
}

/**
 * A SQLite database as the server reads it: its tables with their row counts, and the first rows
 * of the one chosen. A file that cannot be opened as a database shows as bytes.
 */
export default function DatabaseView({ url }: { url: string }) {
  const endpoint = FileInspection.endpoint(url);
  const contents = useQuery({
    queryKey: ["inspect", "database", endpoint],
    queryFn: ({ signal }) =>
      endpoint === null
        ? Promise.reject(new Error("This database cannot be read here."))
        : FileInspection.archive(endpoint, signal),
    staleTime: 0,
    gcTime: 0,
  });
  if (contents.isPending) return <TextFrameLoading />;
  if (contents.isError)
    return <PreviewError message={contents.error.message} />;
  const data = contents.data;
  if (
    endpoint === null ||
    data.type !== "database" ||
    data.listing.type !== "tables"
  )
    return <BinaryView url={url} />;
  return (
    <Tables
      key={endpoint}
      endpoint={endpoint}
      tables={data.listing.tables}
      moreTables={data.listing.moreTables}
    />
  );
}
