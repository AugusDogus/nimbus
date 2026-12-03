import type { ChangeEvent } from "react";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { ByteSize } from "@/lib/byte-size";
import { ExpiryDate, ExpiryDraft, ExpirySelect } from "./link-expiry";

/** Form state for creating and editing an upload link (a file request). */
export type UploadLinkDraft = {
  expiry: ExpiryDraft;
  note: string;
  maxFileMegabytes: string;
  maxFiles: string;
  maxTotalMegabytes: string;
};

export const UploadLinkDraft = {
  empty: {
    expiry: ExpiryDraft.never,
    note: "",
    maxFileMegabytes: "",
    maxFiles: "",
    maxTotalMegabytes: "",
  } satisfies UploadLinkDraft,
  from(request: {
    expiresAt: number | null;
    note: string | null;
    maxFileBytes: number | null;
    maxFiles: number | null;
    maxTotalBytes: number | null;
  }): UploadLinkDraft {
    return {
      expiry: ExpiryDraft.from(request.expiresAt),
      note: request.note ?? "",
      maxFileMegabytes: ByteSize.toMegabytesInput(request.maxFileBytes),
      maxFiles: request.maxFiles === null ? "" : String(request.maxFiles),
      maxTotalMegabytes: ByteSize.toMegabytesInput(request.maxTotalBytes),
    };
  },
  same: (a: UploadLinkDraft, b: UploadLinkDraft) =>
    ExpiryDraft.same(a.expiry, b.expiry) &&
    a.note === b.note &&
    a.maxFileMegabytes === b.maxFileMegabytes &&
    a.maxFiles === b.maxFiles &&
    a.maxTotalMegabytes === b.maxTotalMegabytes,
  /** The settings to save, with an expiry in days counted from `now`. */
  toSettings(draft: UploadLinkDraft, now: number) {
    return {
      expiresAt: ExpiryDraft.toTimestamp(draft.expiry, now),
      note: draft.note.trim() || null,
      maxFileBytes: ByteSize.fromMegabytesInput(draft.maxFileMegabytes),
      maxFiles: draft.maxFiles ? Number(draft.maxFiles) : null,
      maxTotalBytes: ByteSize.fromMegabytesInput(draft.maxTotalMegabytes),
    };
  },
} as const;

/** The note, the expiry, then the three limits in a row. Empty limits mean none. */
export function UploadLinkFields({
  id,
  value,
  onChange,
}: {
  id: string;
  value: UploadLinkDraft;
  onChange: (value: UploadLinkDraft) => void;
}) {
  const field = (
    key: "note" | "maxFiles" | "maxFileMegabytes" | "maxTotalMegabytes",
  ) => ({
    value: value[key],
    onChange: (event: ChangeEvent<HTMLInputElement>) =>
      onChange({ ...value, [key]: event.target.value }),
  });
  const limit = (
    key: "maxFiles" | "maxFileMegabytes" | "maxTotalMegabytes",
    label: string,
  ) => (
    <div className="grid min-w-0 content-start gap-1.5">
      <FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
      <Input
        id={`${id}-${key}`}
        type="number"
        placeholder="Any"
        // A count is whole; sizes take fractions of a megabyte.
        inputMode={key === "maxFiles" ? "numeric" : "decimal"}
        min={key === "maxFiles" ? 1 : 0.01}
        max={key === "maxFiles" ? 100_000 : undefined}
        step={key === "maxFiles" ? 1 : "any"}
        {...field(key)}
      />
    </div>
  );
  return (
    <>
      <div className="grid min-w-0 gap-1.5">
        <FieldLabel htmlFor={`${id}-note`}>Note for uploaders</FieldLabel>
        <Input
          id={`${id}-note`}
          maxLength={1000}
          placeholder="Optional"
          {...field("note")}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <ExpirySelect
          id={`${id}-expiry`}
          value={value.expiry}
          onChange={(expiry) => onChange({ ...value, expiry })}
        />
        <ExpiryDate
          id={`${id}-expiry`}
          value={value.expiry}
          onChange={(expiry) => onChange({ ...value, expiry })}
        />
      </div>
      {/* Three across only where each field can show its largest value whole. */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {limit("maxFiles", "Files")}
        {limit("maxFileMegabytes", "Each, MB")}
        {limit("maxTotalMegabytes", "Total, MB")}
      </div>
    </>
  );
}
