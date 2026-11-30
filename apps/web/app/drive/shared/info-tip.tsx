import { useEffect, useState } from "react";
import { InfoIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";

/**
 * A small info button with a one-line tip: shown on hover and focus, and for a moment after a
 * tap, since a finger cannot hover.
 */
export function InfoTip({ label, tip }: { label: string; tip: string }) {
  const [tapped, setTapped] = useState(false);
  useEffect(() => {
    if (!tapped) return;
    const id = setTimeout(() => setTapped(false), 2500);
    return () => clearTimeout(id);
  }, [tapped]);
  return (
    <Tooltip content={tip} forceOpen={tapped || undefined}>
      <Button
        type="button"
        variant="ghost"
        size="icon-compact"
        aria-label={label}
        className="touch-hit size-6 [&_svg]:size-3.5"
        onPointerUp={(event) => {
          if (event.pointerType !== "mouse") setTapped(true);
        }}
      >
        <InfoIcon aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}
