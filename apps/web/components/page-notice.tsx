import type { ReactNode } from "react";

/**
 * Why a page cannot show what its address names, such as a page or folder that is not there or
 * one the account may not open, and a way on from it. Its buttons are outlined, as empty
 * listings' are; one that tries again may stand out.
 */
export function PageNotice({
  title,
  description,
  actions,
}: {
  title: string;
  description: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className="space-y-4 rounded-lg border p-8">
      <h1 className="text-balance text-xl font-semibold">{title}</h1>
      <p className="text-pretty text-sm text-muted-foreground">{description}</p>
      <div className="flex flex-wrap gap-3">{actions}</div>
    </div>
  );
}
