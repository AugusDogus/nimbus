import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { FieldLabel } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";

/**
 * What saving a link does to its password. A link without one has none or a new one; a link
 * with one keeps it, changes it or loses it.
 */
export type PasswordDraft =
  | { kind: "none" }
  | { kind: "keep" }
  | { kind: "new"; value: string }
  | { kind: "remove" };

type Choice = "keep" | "new" | "remove";
const choices: Record<Choice, string> = {
  keep: "Keep current",
  new: "Change",
  remove: "Remove",
};
const isChoice = (value: string): value is Choice =>
  Object.hasOwn(choices, value);

export const PasswordDraft = {
  /** How a link opens in an editor: a new link or an unprotected one has none. */
  initial: (passwordProtected: boolean): PasswordDraft =>
    passwordProtected ? { kind: "keep" } : { kind: "none" },
  same: (a: PasswordDraft, b: PasswordDraft) =>
    a.kind === b.kind &&
    (a.kind !== "new" || b.kind !== "new" || a.value === b.value),
  /** The field to send when creating a link. */
  toCreate: (draft: PasswordDraft) =>
    draft.kind === "new" ? { password: draft.value } : {},
  /** The change to send when updating a link. */
  toUpdate: (draft: PasswordDraft) =>
    draft.kind === "new"
      ? { kind: "set" as const, value: draft.value }
      : draft.kind === "remove"
        ? { kind: "remove" as const }
        : { kind: "keep" as const },
} as const;

/**
 * A switch for a link without a password, or Keep, Change and Remove for one that has it; then
 * the new password when one is being set.
 */
export function PasswordFields({
  id,
  passwordProtected,
  value,
  onChange,
}: {
  id: string;
  passwordProtected: boolean;
  value: PasswordDraft;
  onChange: (value: PasswordDraft) => void;
}) {
  return (
    <>
      {passwordProtected ? (
        <div className="grid min-w-0 gap-1.5">
          <FieldLabel htmlFor={`${id}-password-choice`}>Password</FieldLabel>
          <Select
            value={value.kind === "none" ? "keep" : value.kind}
            onValueChange={(choice) => {
              if (!isChoice(choice)) return;
              onChange(
                choice === "new"
                  ? { kind: "new", value: "" }
                  : { kind: choice },
              );
            }}
          >
            <SelectTrigger id={`${id}-password-choice`} className="w-full" />
            <SelectContent className="max-w-[var(--available-width)]">
              {Object.entries(choices).map(([choice, label], index) => (
                <SelectItem index={index} key={choice} value={choice}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <Switch
          label="Password"
          className="-mx-3 w-fit"
          checked={value.kind === "new"}
          onToggle={() =>
            onChange(
              value.kind === "new"
                ? { kind: "none" }
                : { kind: "new", value: "" },
            )
          }
        />
      )}
      {value.kind === "new" && (
        <div className="grid min-w-0 gap-1.5">
          <FieldLabel htmlFor={`${id}-password`} className="sr-only">
            New password
          </FieldLabel>
          <Input
            id={`${id}-password`}
            type="password"
            autoComplete="new-password"
            placeholder={passwordProtected ? "New password" : "Password"}
            required
            minLength={8}
            maxLength={128}
            value={value.value}
            onChange={(event) =>
              onChange({ kind: "new", value: event.target.value })
            }
          />
        </div>
      )}
    </>
  );
}
