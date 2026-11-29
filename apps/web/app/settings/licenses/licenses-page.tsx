import { useSuspenseQuery } from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { SettingsSection } from "../settings-section";
import { Notices } from "./notices";

/** A work by others that Nimbus shows, credited in one row. */
type Credit = {
  key: string;
  name: string;
  credit: string;
  /** Where the work comes from; the credit links there. */
  source: string | null;
  /** The licence and notice texts, each opened by its own link. */
  texts: readonly { label: string; href: string }[];
};

const link =
  "underline decoration-border underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm";

function CreditList({ label, credits }: { label: string; credits: Credit[] }) {
  return (
    <ul aria-label={label} className="divide-y divide-border/50">
      {credits.map((each) => (
        <li
          key={each.key}
          className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="break-words text-sm font-medium">{each.name}</p>
            <p className="text-pretty break-words text-sm text-muted-foreground">
              {each.source ? (
                <a
                  className={link}
                  href={each.source}
                  target="_blank"
                  rel="noreferrer"
                >
                  {each.credit}
                </a>
              ) : (
                each.credit
              )}
            </p>
          </div>
          {each.texts.length > 0 && (
            <div className="flex shrink-0 gap-4 text-sm text-muted-foreground">
              {each.texts.map((text) => (
                <a
                  key={text.href}
                  className={link}
                  href={text.href}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${each.name} ${text.label.toLowerCase()}`}
                >
                  {text.label}
                </a>
              ))}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

export function LicensesPage() {
  const { data } = useSuspenseQuery(trpc.appearance.iconSets.queryOptions());
  const iconSets = data.sets.flatMap((set): Credit[] =>
    set.credit
      ? [
          {
            key: set.id,
            name: set.name,
            credit: set.credit,
            source: set.homepage,
            texts: set.licence ? [{ label: "License", href: set.licence }] : [],
          },
        ]
      : [],
  );
  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-balance text-2xl font-semibold">Licenses</h1>
        <p className="text-pretty text-sm text-muted-foreground">
          Work by others that Nimbus shows you.
        </p>
      </div>
      <SettingsSection title="File icons">
        <CreditList label="File icon sets" credits={iconSets} />
      </SettingsSection>
      <SettingsSection title="Adapted work">
        <CreditList
          label="Adapted work"
          credits={Notices.all.map((notice) => ({
            key: notice.id,
            name: notice.name,
            credit: notice.credit,
            source: notice.source,
            texts: [
              { label: "License", href: notice.licence },
              { label: "Notice", href: notice.notice },
            ],
          }))}
        />
      </SettingsSection>
    </div>
  );
}
