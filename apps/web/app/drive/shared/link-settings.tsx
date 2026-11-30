import type { ShareMode } from "@nimbus/api/drive-store";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { ExpiryDate, ExpiryDraft, ExpirySelect } from "./link-expiry";
import { InfoTip } from "./info-tip";

/** Form state for the settings shared by creating and editing a public link. */
export type LinkSettingsDraft = {
  expiry: ExpiryDraft;
  maxDownloads: string;
  mode: ShareMode;
};

export const LinkSettingsDraft = {
  empty: {
    expiry: ExpiryDraft.never,
    maxDownloads: "",
    mode: "download",
  } satisfies LinkSettingsDraft,
  from(share: {
    expiresAt: number | null;
    maxDownloads: number | null;
    mode: ShareMode;
  }): LinkSettingsDraft {
    return {
      expiry: ExpiryDraft.from(share.expiresAt),
      maxDownloads:
        share.maxDownloads === null ? "" : String(share.maxDownloads),
      mode: share.mode,
    };
  },
  /** Whether two drafts hold the same settings. */
  same: (a: LinkSettingsDraft, b: LinkSettingsDraft) =>
    ExpiryDraft.same(a.expiry, b.expiry) &&
    a.maxDownloads === b.maxDownloads &&
    a.mode === b.mode,
  /** The settings to save, with an expiry in days counted from `now`. */
  toSettings(draft: LinkSettingsDraft, now: number) {
    return {
      expiresAt: ExpiryDraft.toTimestamp(draft.expiry, now),
      maxDownloads: draft.maxDownloads ? Number(draft.maxDownloads) : null,
      mode: draft.mode,
    };
  },
} as const;

/** Expiry and open limit side by side, then the date when one is picked. */
export function LinkSettingsFields({
  id,
  value,
  onChange,
}: {
  id: string;
  value: LinkSettingsDraft;
  onChange: (value: LinkSettingsDraft) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <ExpirySelect
          id={`${id}-expiry`}
          value={value.expiry}
          onChange={(expiry) => onChange({ ...value, expiry })}
        />
        <div className="grid min-w-0 content-start gap-1.5">
          <span className="flex h-6 items-center gap-1">
            <FieldLabel htmlFor={`${id}-limit`}>Open limit</FieldLabel>
            <InfoTip
              label="About open limit"
              tip="The link stops after this many opens. Previews count."
            />
          </span>
          <Input
            id={`${id}-limit`}
            type="number"
            inputMode="numeric"
            min={1}
            max={1_000_000}
            step={1}
            placeholder="None"
            value={value.maxDownloads}
            onChange={(event) =>
              onChange({ ...value, maxDownloads: event.target.value })
            }
          />
        </div>
      </div>
      <ExpiryDate
        id={`${id}-expiry`}
        value={value.expiry}
        onChange={(expiry) => onChange({ ...value, expiry })}
      />
    </>
  );
}
