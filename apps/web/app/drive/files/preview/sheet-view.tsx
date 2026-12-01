import { useState } from "react";
import { Button } from "@/components/ui/button";
import { OfficeLoad } from "./office-load";
import { OfficeQuery, type OfficeResult } from "./office-query";
import { PreviewShape } from "./preview-shape";
import { SHEET_LIMITS, type Sheet, type Workbook } from "./workbook";
import type { WorkbookRequest } from "./workbook.worker";

type Ready = Extract<Workbook, { type: "ready" }>;

const loader =
  (zipped: boolean) =>
  async (url: string, signal: AbortSignal): Promise<OfficeResult<Ready>> => {
    const bytes = await OfficeLoad.bytes(url, signal);
    if (bytes === "too-large") return { type: "too-large" };
    const request: WorkbookRequest = { bytes, zipped };
    const book = await OfficeLoad.inWorker<Workbook>(
      new Worker(new URL("./workbook.worker.ts", import.meta.url), {
        type: "module",
      }),
      request,
      [bytes.buffer],
      signal,
      { type: "too-large" },
    );
    return book.type === "ready" ? { type: "ready", value: book } : book;
  };

const loadZipped = loader(true);
const loadBinary = loader(false);

/** A1-style column names: A to Z, then AA, AB and on. */
function columnName(index: number) {
  let name = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26))
    name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

function SheetTable({ sheet }: { sheet: Sheet }) {
  const columns = sheet.rows.reduce(
    (widest, row) => Math.max(widest, row.length),
    0,
  );
  if (sheet.rows.length === 0)
    return (
      <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        This sheet is empty
      </p>
    );
  return (
    <div>
      <table className="w-max min-w-full border-collapse text-left text-sm">
        <thead className="sticky top-0 z-10 bg-muted">
          <tr>
            <th className="border-b px-2 py-1.5" />
            {Array.from({ length: columns }, (_, index) => (
              <th
                key={index}
                scope="col"
                className="border-b px-3 py-1.5 text-center text-xs font-medium text-muted-foreground"
              >
                {columnName(index)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {sheet.rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-b border-border/60">
              <th
                scope="row"
                className="sticky left-0 bg-muted px-2 py-1.5 text-right text-xs font-medium text-muted-foreground"
              >
                {rowIndex + 1}
              </th>
              {Array.from({ length: columns }, (_, index) => (
                <td key={index} className="whitespace-pre px-3 py-1.5">
                  {row[index] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(sheet.moreRows || sheet.moreColumns) && (
        <p className="p-3 text-xs text-muted-foreground">
          Showing the first{" "}
          {[
            sheet.moreRows && `${sheet.rows.length.toLocaleString()} rows`,
            sheet.moreColumns &&
              `${SHEET_LIMITS.columns.toLocaleString()} columns`,
          ]
            .filter(Boolean)
            .join(" and ")}
          . Download the file to see the rest.
        </p>
      )}
    </div>
  );
}

function Sheets({ book }: { book: Ready }) {
  const [active, setActive] = useState(0);
  const sheet = book.sheets[active];
  return (
    <>
      <div className={PreviewShape.frame} data-preview-scroll>
        {sheet && <SheetTable key={active} sheet={sheet} />}
      </div>
      <div className={PreviewShape.actions}>
        {/* Plain buttons rather than tabs: the tabs component would regroup the startup code
            of the pages that use it. */}
        {book.sheets.length > 1 && (
          <div
            role="group"
            aria-label="Sheets"
            className="flex max-w-full gap-1 overflow-x-auto"
          >
            {book.sheets.map((each, index) => (
              <Button
                key={index}
                variant="ghost"
                size="compact"
                active={index === active}
                aria-pressed={index === active}
                onClick={() => setActive(index)}
              >
                {each.name}
              </Button>
            ))}
          </div>
        )}
        {book.moreSheets && (
          <p>Showing the first {SHEET_LIMITS.sheets} sheets.</p>
        )}
      </div>
    </>
  );
}

/** A spreadsheet's sheets as tables of the text their cells show, one button per sheet. */
export default function SheetView({
  url,
  zipped,
}: {
  url: string;
  /** Whether the file is a ZIP package (xlsx, xlsm, ods) rather than an older binary one (xls). */
  zipped: boolean;
}) {
  return (
    <OfficeQuery
      url={url}
      load={zipped ? loadZipped : loadBinary}
      render={(book) => <Sheets book={book} />}
    />
  );
}
