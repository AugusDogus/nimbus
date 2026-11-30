import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { FieldLabel } from "@/components/ui/field";

/** When a link stops working: never, a number of days after it is saved, or on a chosen date. */
export type ExpiryDraft =
  | { kind: "never" }
  | { kind: "in"; days: 1 | 7 | 30 }
  | { kind: "on"; date: string };

const day = 24 * 60 * 60 * 1000;

/** Value for a `datetime-local` input in the browser's time zone. */
export const localDateTimeInput = (timestamp: number) =>
  new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);

const choices = {
  never: { label: "Never", draft: { kind: "never" } },
  "1": { label: "In 1 day", draft: { kind: "in", days: 1 } },
  "7": { label: "In 7 days", draft: { kind: "in", days: 7 } },
  "30": { label: "In 30 days", draft: { kind: "in", days: 30 } },
  on: { label: "Pick a date", draft: { kind: "on", date: "" } },
} as const satisfies Record<string, { label: string; draft: ExpiryDraft }>;
type Choice = keyof typeof choices;
const isChoice = (value: string): value is Choice =>
  Object.hasOwn(choices, value);
const choiceOf = (draft: ExpiryDraft): Choice =>
  draft.kind === "in" ? `${draft.days}` : draft.kind;

export const ExpiryDraft = {
  never: { kind: "never" } satisfies ExpiryDraft,
  /** A saved link's expiry, as its date. */
  from: (expiresAt: number | null): ExpiryDraft =>
    expiresAt === null
      ? { kind: "never" }
      : { kind: "on", date: localDateTimeInput(expiresAt) },
  same: (a: ExpiryDraft, b: ExpiryDraft) =>
    choiceOf(a) === choiceOf(b) &&
    (a.kind !== "on" || b.kind !== "on" || a.date === b.date),
  /** The expiry to save, counting days from `now`. */
  toTimestamp(draft: ExpiryDraft, now: number): number | null {
    if (draft.kind === "never") return null;
    if (draft.kind === "in") return now + draft.days * day;
    return new Date(draft.date).getTime();
  },
} as const;

/** The expiry choice. `id` names the select; the date field, when shown, takes `${id}-date`. */
export function ExpirySelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ExpiryDraft;
  onChange: (value: ExpiryDraft) => void;
}) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <FieldLabel htmlFor={id} className="flex h-6 items-center">
        Expires
      </FieldLabel>
      <Select
        value={choiceOf(value)}
        onValueChange={(choice) => {
          if (isChoice(choice)) onChange(choices[choice].draft);
        }}
      >
        <SelectTrigger id={id} className="w-full" />
        <SelectContent className="max-w-[var(--available-width)]">
          {Object.entries(choices).map(([choice, { label }], index) => (
            <SelectItem index={index} key={choice} value={choice}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The date for "Pick a date"; nothing for the other choices. */
export function ExpiryDate({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ExpiryDraft;
  onChange: (value: ExpiryDraft) => void;
}) {
  // The picker starts no earlier than the editor opened; the server refuses a past date anyway.
  const [opened] = useState(() => localDateTimeInput(Date.now()));
  if (value.kind !== "on") return null;
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <FieldLabel htmlFor={`${id}-date`} className="flex h-6 items-center">
        Date
      </FieldLabel>
      <Input
        id={`${id}-date`}
        type="datetime-local"
        required
        min={opened}
        value={value.date}
        onChange={(event) => onChange({ kind: "on", date: event.target.value })}
      />
    </div>
  );
}
