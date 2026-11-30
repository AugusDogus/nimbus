import { DownloadIcon, EyeIcon, UploadIcon } from "lucide-react";
import type { ShareMode } from "@nimbus/api/drive-store";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip } from "@/components/ui/tooltip";

/** What a link lets visitors do: a public link's mode, or upload into a folder. */
export type LinkKind = ShareMode | "upload";

const kinds = {
  view: {
    label: "View only",
    short: "View",
    icon: EyeIcon,
    tip: "Previews only. Hides downloads and ZIPs.",
  },
  download: {
    label: "View and download",
    short: "Download",
    icon: DownloadIcon,
    tip: "Previews, downloads and ZIPs.",
  },
  upload: {
    label: "Upload only",
    short: "Upload",
    icon: UploadIcon,
    tip: "Visitors upload into this folder without seeing its files.",
  },
} as const satisfies Record<LinkKind, object>;

export const LinkKind = {
  label: (kind: LinkKind) => kinds[kind].label,
  icon: (kind: LinkKind) => kinds[kind].icon,
  tip: (kind: LinkKind) => kinds[kind].tip,
} as const;

/** One choice among `options`, as a row of pressed buttons. */
export function LinkKindToggle<Kind extends LinkKind>({
  options,
  value,
  onChange,
}: {
  options: readonly Kind[];
  value: Kind;
  onChange: (kind: Kind) => void;
}) {
  return (
    <ToggleGroup
      aria-label="Link type"
      value={[value]}
      onValueChange={([next]) => {
        const option = options.find((kind) => kind === next);
        // Pressing the chosen one again leaves no choice; it stays chosen.
        if (option) onChange(option);
      }}
      variant="default"
      size="sm"
      spacing={1}
      className="w-full rounded-lg bg-muted/70 p-1"
    >
      {options.map((kind) => {
        const Icon = kinds[kind].icon;
        return (
          <Tooltip key={kind} content={kinds[kind].tip}>
            <ToggleGroupItem
              value={kind}
              className="h-8 min-w-0 flex-1 shrink rounded-md px-2 pointer-coarse:h-10 data-pressed:bg-card data-pressed:shadow-sm dark:data-pressed:bg-accent"
            >
              <Icon className="size-4" aria-hidden="true" />
              {kinds[kind].short}
            </ToggleGroupItem>
          </Tooltip>
        );
      })}
    </ToggleGroup>
  );
}
