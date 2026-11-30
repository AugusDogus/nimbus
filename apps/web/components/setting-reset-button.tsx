import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * Puts a setting back to its default. Shown beside the setting's name only while the setting
 * differs from its default, so its presence says the setting was changed.
 */
export function SettingResetButton({
  label,
  onReset,
  className,
}: {
  /** The setting's name, as in "Reset grouping to default". */
  label: string;
  onReset: () => void;
  /** Its size where it sits, as a menu's small label or a drawer's taller one. */
  className?: string;
}) {
  return (
    <Tooltip content="Reset to default">
      <Button
        variant="ghost"
        size="icon-compact"
        aria-label={`Reset ${label} to default`}
        className={cn("touch-hit size-5 [&_svg]:size-3", className)}
        onClick={(event) => {
          // A menu or row holding it acts on its own clicks.
          event.stopPropagation();
          onReset();
        }}
      >
        <Undo2 aria-hidden />
      </Button>
    </Tooltip>
  );
}
