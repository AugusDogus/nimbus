import { useId, type ReactNode } from "react";
import { InfoTip } from "./info-tip";

/** One part of the sharing dialog: a small heading with its tip, an optional action, then rows. */
export function ShareSection({
  title,
  tip,
  action,
  children,
}: {
  title: string;
  tip: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className="py-3.5">
      <div className="mb-1.5 flex min-h-8 items-center gap-1">
        <h3 id={heading} className="text-sm font-semibold">
          {title}
        </h3>
        <InfoTip label={`About ${title.toLowerCase()}`} tip={tip} />
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}
