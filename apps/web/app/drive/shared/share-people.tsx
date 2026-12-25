import { useEffect, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { Combobox } from "@base-ui/react/combobox";
import { ChevronDownIcon, UsersIcon } from "lucide-react";
import type { Permission } from "@nimbus/api/drive-store";
import type { HomesExposure } from "@nimbus/api/home-container-sharing";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownContent,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
} from "@/components/ui/dropdown";
import { Input } from "@/components/ui/input";
import { MenuItem } from "@/components/ui/menu-item";
import { Elevated } from "@/lib/elevated";
import { queryClient, trpcClient } from "@/lib/trpc";
import { HomeFoldersNotice, HomesExposureGate } from "./home-folders-notice";
import { ShareSection } from "./share-section";

/** Each level's name, as its menu option and the menu's button both say it. */
const levels: Record<Permission, string> = {
  read: "View and download",
  write: "Edit files",
  admin: "Manage files and sharing",
};
const permissions = ["read", "write", "admin"] as const satisfies Permission[];

type Subject = { type: "user" | "group"; id: string };
/** Someone access can be given to: an account or a group, as the dialog names it. */
type Person = { subject: Subject; name: string; detail: string };
const keyOf = (subject: Subject) => `${subject.type}:${subject.id}`;

function PersonAvatar({ person }: { person: Person }) {
  return (
    <Avatar aria-hidden="true">
      <AvatarFallback className="bg-foreground/8 text-[13px] font-semibold text-foreground">
        {person.subject.type === "group" ? (
          <UsersIcon className="size-4" />
        ) : (
          person.name.slice(0, 1).toUpperCase()
        )}
      </AvatarFallback>
    </Avatar>
  );
}

function PersonText({ person }: { person: Person }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{person.name}</span>
      <span className="block truncate text-xs text-muted-foreground">
        {person.detail}
      </span>
    </span>
  );
}

/**
 * The level a person has, as a menu that changes it; `onRemove` adds Remove access. `fixed`
 * keeps the level as it is, as while a home folders warning waits for its confirmation.
 */
function LevelMenu({
  name,
  level,
  disabled,
  fixed = false,
  onLevel,
  onRemove,
}: {
  name: string;
  level: Permission;
  disabled: boolean;
  fixed?: boolean;
  onLevel: (level: Permission) => void;
  onRemove?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="compact"
            trailingIcon={ChevronDownIcon}
            disabled={disabled}
            aria-label={`Access for ${name}: ${levels[level]}`}
            className="touch-hit shrink-0 pointer-coarse:h-9"
          >
            {levels[level]}
          </Button>
        }
      />
      <DropdownContent
        align="end"
        className="w-56"
        checkedIndex={permissions.indexOf(level)}
      >
        {permissions.map((permission, index) => (
          <MenuItem
            key={permission}
            index={index}
            label={levels[permission]}
            checked={permission === level}
            disabled={fixed && permission !== level}
            closeOnClick
            onSelect={() => {
              if (permission !== level) onLevel(permission);
            }}
          />
        ))}
        {onRemove && (
          <>
            <DropdownSeparator />
            <MenuItem
              index={permissions.length}
              label="Remove access"
              destructive
              closeOnClick
              onSelect={onRemove}
            />
          </>
        )}
      </DropdownContent>
    </DropdownMenu>
  );
}

/**
 * Who has access to `path` given here, and a field to add someone. Reports through
 * `onUnsavedChange` whether someone is picked or typed but not added yet.
 */
export function SharePeople({
  path,
  name,
  exposure,
  inputRef,
  onUnsavedChange,
}: {
  path: string;
  /** The item as warnings name it. */
  name: string;
  exposure: HomesExposure | undefined;
  /** The add field, which the dialog focuses as it opens. */
  inputRef?: Ref<HTMLInputElement>;
  onUnsavedChange: (unsaved: boolean) => void;
}) {
  const people = useQuery({
    queryKey: ["people", path],
    queryFn: () => trpcClient.access.people.query({ path }),
  });
  const groups = useQuery({
    queryKey: ["groups"],
    queryFn: () => trpcClient.access.groups.query(),
  });
  const grants = useQuery({
    queryKey: ["permissions", path],
    queryFn: () => trpcClient.access.permissions.query({ path }),
  });
  const directory: Person[] = [
    ...(people.data ?? []).map((person) => ({
      subject: { type: "user" as const, id: person.id },
      name: person.name,
      detail: person.email,
    })),
    ...(groups.data ?? []).map((group) => ({
      subject: { type: "group" as const, id: group.id },
      name: group.name,
      detail: "Group",
    })),
  ];
  const find = (subject: Subject): Person =>
    directory.find((person) => keyOf(person.subject) === keyOf(subject)) ?? {
      subject,
      name: subject.type === "user" ? "User" : "Group",
      detail: subject.type === "user" ? "Account" : "Group",
    };
  const granted = new Set(
    (grants.data ?? []).map((grant) => keyOf(grant.subject)),
  );
  const candidates = directory.filter(
    (person) => !granted.has(keyOf(person.subject)),
  );
  const [picked, setPicked] = useState<Person | null>(null);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<Permission>("read");
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unsaved = picked !== null || query !== "";
  useEffect(() => onUnsavedChange(unsaved), [unsaved, onUnsavedChange]);
  const blocked = HomesExposureGate.blocked(exposure, acknowledged);
  /** Runs a change and reloads the rows; false when it failed, with the reason shown. */
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["permissions", path] }),
        // Every file's: items inside a shared folder show its people too.
        queryClient.invalidateQueries({ queryKey: ["details", "sharing"] }),
      ]);
      return true;
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Access could not be changed. Nothing was saved. Try again.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  // Granting again replaces a person's level, so the same call adds and changes access.
  const grant = (subject: Subject, permission: Permission) =>
    perform(() =>
      trpcClient.access.grant.mutate({
        path,
        subject,
        permission,
        ...HomesExposureGate.input(exposure, acknowledged),
      }),
    );
  const add = async (person: Person) => {
    if (!(await grant(person.subject, level))) return;
    setPicked(null);
    setQuery("");
    setLevel("read");
    setAcknowledged(false);
  };
  return (
    <ShareSection
      title="People"
      tip="Access from parent folders still applies."
    >
      <Combobox.Root
        items={candidates}
        value={picked}
        onValueChange={(person) => setPicked(person)}
        inputValue={query}
        onInputValueChange={(value) => {
          setQuery(value);
          // Typing over a pick starts a new search.
          if (picked && value !== picked.name) setPicked(null);
        }}
        itemToStringLabel={(person) => person.name}
        isItemEqualToValue={(a, b) => keyOf(a.subject) === keyOf(b.subject)}
        filter={(person, search) => {
          const words = search.trim().toLowerCase();
          return (
            person.name.toLowerCase().includes(words) ||
            person.detail.toLowerCase().includes(words)
          );
        }}
        disabled={exposure?.kind === "refused"}
      >
        <div className="flex items-center gap-2">
          <Combobox.Input
            ref={inputRef}
            aria-label="Add people or groups"
            placeholder="Add people or groups"
            render={<Input className="flex-1" />}
          />
          {picked && (
            <>
              <LevelMenu
                name={picked.name}
                level={level}
                disabled={busy}
                onLevel={setLevel}
              />
              <Button
                type="button"
                disabled={busy || blocked}
                aria-describedby={
                  exposure?.kind === "none" ? undefined : "share-grant-homes"
                }
                onClick={() => void add(picked)}
                className="pointer-coarse:h-11"
              >
                Add
              </Button>
            </>
          )}
        </div>
        <Combobox.Portal>
          <Combobox.Positioner
            sideOffset={6}
            className="z-[var(--z-popover,60)] w-[var(--anchor-width)] outline-none"
          >
            <Combobox.Popup
              render={<Elevated offset={2} shadowLevel={3} />}
              className="max-h-[min(280px,var(--available-height))] overflow-y-auto overscroll-contain rounded-xl p-1 outline-none"
            >
              <Combobox.Empty className="px-2 py-1.5 text-sm text-muted-foreground empty:hidden">
                No one else to add.
              </Combobox.Empty>
              <Combobox.List>
                {(person: Person) => (
                  <Combobox.Item
                    key={keyOf(person.subject)}
                    value={person}
                    className="flex cursor-default items-center gap-2.5 rounded-lg px-2 py-1.5 outline-none select-none data-highlighted:bg-accent"
                  >
                    <PersonAvatar person={person} />
                    <PersonText person={person} />
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      <div className="mt-2 empty:hidden">
        <HomeFoldersNotice
          id="share-grant-homes"
          name={name}
          sharing="grant"
          exposure={exposure}
          acknowledged={acknowledged}
          onAcknowledgedChange={setAcknowledged}
        />
      </div>
      {grants.data?.length === 0 ? (
        <p className="pt-2 text-sm text-muted-foreground">No one added yet.</p>
      ) : (
        <ul aria-label="People with access" className="mt-1">
          {grants.data?.map((entry) => {
            const person = find(entry.subject);
            return (
              <li
                key={entry.id}
                className="flex min-h-12 items-center gap-2.5 py-1.5"
              >
                <PersonAvatar person={person} />
                <PersonText person={person} />
                <LevelMenu
                  name={person.name}
                  level={entry.permission}
                  disabled={busy}
                  fixed={blocked}
                  onLevel={(permission) =>
                    void grant(entry.subject, permission)
                  }
                  onRemove={() =>
                    void perform(() =>
                      trpcClient.access.revoke.mutate({ path, id: entry.id }),
                    )
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      {(error || grants.error || people.error || groups.error) && (
        <p role="alert" className="pt-2 text-pretty text-sm text-destructive">
          {error ??
            grants.error?.message ??
            people.error?.message ??
            groups.error?.message}
        </p>
      )}
    </ShareSection>
  );
}
