import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
} from "lucide-react";
import type { HomesExposure } from "@nimbus/api/home-container-sharing";
import { Button } from "@/components/ui/button";
import {
  DropdownContent,
  DropdownMenu,
  DropdownTrigger,
} from "@/components/ui/dropdown";
import { MenuItem } from "@/components/ui/menu-item";
import { Tooltip } from "@/components/ui/tooltip";
import { queryClient, trpcClient } from "@/lib/trpc";
import { toast } from "@/lib/toast";
import {
  LinkEditor,
  type CreatedLink,
  type LinkEditing,
  type ShareLink,
} from "./link-editor";
import { LinkKind } from "./link-kind";
import { ShareSection } from "./share-section";

/** A row in Links: a public link. */
type LinkRow = { kind: "share"; link: ShareLink };

const keyOf = (row: LinkRow) => `${row.kind}:${row.link.id}`;
const kindOf = (row: LinkRow) => row.link.mode;
const urlOf = (row: LinkRow) => `${window.location.origin}/s/${row.link.token}`;

const hour = 60 * 60 * 1000;
const day = 24 * hour;

/** Time left before `expiresAt`, as of `now`: "6d left", "5h left" or "Expired". */
function timeLeft(expiresAt: number, now: number) {
  const left = expiresAt - now;
  if (left <= 0) return "Expired";
  if (left < day) return `${Math.max(1, Math.round(left / hour))}h left`;
  return `${Math.round(left / day)}d left`;
}

const opens = (count: number) => `${count} ${count === 1 ? "open" : "opens"}`;

/** The facts under a link's type: expiry, password and opens. */
function LinkFacts({ row, now }: { row: LinkRow; now: number }) {
  const { expiresAt, passwordProtected } = row.link;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
      {expiresAt === null ? (
        <span>No expiry</span>
      ) : (
        <Tooltip
          content={`Expires ${new Date(expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`}
        >
          <span className="inline-flex items-center gap-1">
            <ClockIcon className="size-3" aria-hidden="true" />
            {timeLeft(expiresAt, now)}
          </span>
        </Tooltip>
      )}
      {passwordProtected && (
        <span className="inline-flex items-center gap-1">
          <LockIcon className="size-3" aria-hidden="true" />
          Password
        </span>
      )}
      <span>
        {row.link.maxDownloads === null
          ? opens(row.link.downloadCount)
          : `${row.link.downloadCount}/${opens(row.link.maxDownloads)}`}
      </span>
    </span>
  );
}

function CopyButton({ row }: { row: LinkRow }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);
  const url = urlOf(row);
  return (
    <Tooltip content={copied ? "Copied" : url}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={copied ? "Copied" : "Copy link"}
        className={copied ? "text-primary" : undefined}
        onClick={() => {
          navigator.clipboard.writeText(url).then(
            () => {
              setCopied(true);
              toast.success("Link copied");
            },
            () => toast.error("Copy failed. Try again."),
          );
        }}
      >
        {copied ? (
          <CheckIcon aria-hidden="true" />
        ) : (
          <CopyIcon aria-hidden="true" />
        )}
      </Button>
    </Tooltip>
  );
}

/** Asks before a link stops working, in the row's place. */
function TurnOffConfirm({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <li className="my-0.5 flex flex-wrap items-center gap-2 rounded-lg bg-destructive/10 px-2.5 py-2">
      <p className="min-w-44 flex-1 text-pretty text-sm">
        <span className="font-medium">Turn off this link?</span> Its address
        stops working for good.
      </p>
      <Button
        ref={cancel}
        type="button"
        variant="ghost"
        size="compact"
        disabled={busy}
        onClick={onCancel}
        className="pointer-coarse:h-9"
      >
        Cancel
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="compact"
        disabled={busy}
        onClick={onConfirm}
        className="pointer-coarse:h-9"
      >
        Turn off
      </Button>
    </li>
  );
}

/**
 * The public links to `entry` this account made. Each row
 * copies, edits in place or turns off; New link opens the same editor above them. Reports
 * through `onUnsavedChange` whether an open editor holds changes.
 */
export function ShareLinks({
  entry,
  name,
  exposure,
  onUnsavedChange,
}: {
  entry: { path: string };
  /** The item as warnings name it. */
  name: string;
  exposure: HomesExposure | undefined;
  onUnsavedChange: (unsaved: boolean) => void;
}) {
  const shares = useQuery({
    queryKey: ["shares"],
    queryFn: () => trpcClient.shares.list.query(),
  });
  const rows: LinkRow[] = (shares.data ?? [])
    .filter((link) => link.path === entry.path)
    .map((link) => ({ kind: "share" as const, link }))
    .sort((a, b) => b.link.createdAt - a.link.createdAt);
  const now = shares.dataUpdatedAt;
  const [editing, setEditing] = useState<
    (LinkEditing & { key: string }) | null
  >(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Where focus goes once an editor or a question closes: New link, or a row's options.
  const section = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<string | null>(null);
  useEffect(() => {
    if (focusAfter.current === null) return;
    // The section, so New link in its heading is found too.
    section.current
      ?.closest("section")
      ?.querySelector<HTMLElement>(`[data-focus-key="${focusAfter.current}"]`)
      ?.focus();
    focusAfter.current = null;
  });
  const close = (key: string) => {
    setEditing(null);
    setConfirming(null);
    focusAfter.current = key;
  };
  const turnOff = async (row: LinkRow) => {
    setBusy(true);
    setError(null);
    try {
      await trpcClient.shares.revoke.mutate({ id: row.link.id });
      await queryClient.invalidateQueries({ queryKey: ["shares"] });
      close("new");
      toast.success("Link turned off");
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link could not be turned off. It still works. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  const created = (link: CreatedLink) => {
    close("new");
    navigator.clipboard.writeText(link.url).then(
      () => toast.success("Link created and copied"),
      () => toast.success("Link created. Copy it from its row."),
    );
  };
  const editor = (editing: LinkEditing & { key: string }) => (
    <LinkEditor
      editing={editing}
      path={entry.path}
      name={name}
      exposure={exposure}
      onCreated={created}
      onClose={() => close(editing.key)}
      onUnsavedChange={onUnsavedChange}
    />
  );
  return (
    <ShareSection
      title="Links"
      tip="Anyone with a link can open it, no account needed."
      action={
        editing?.kind !== "new" && (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            leadingIcon={PlusIcon}
            data-focus-key="new"
            disabled={exposure?.kind === "refused"}
            onClick={() => {
              setConfirming(null);
              setEditing({ kind: "new", key: "new" });
            }}
            className="touch-hit pointer-coarse:h-9"
          >
            New link
          </Button>
        )
      }
    >
      <div ref={section}>
        {editing?.kind === "new" && editor(editing)}
        {rows.length === 0 && !editing && !shares.isPending && (
          <p className="pt-1 text-sm text-muted-foreground">No links yet.</p>
        )}
        {rows.length > 0 && (
          <ul aria-label="Links">
            {rows.map((row) => {
              const key = keyOf(row);
              if (editing?.key === key)
                return <li key={key}>{editor(editing)}</li>;
              if (confirming === key)
                return (
                  <TurnOffConfirm
                    key={key}
                    busy={busy}
                    onCancel={() => close(key)}
                    onConfirm={() => void turnOff(row)}
                  />
                );
              const kind = kindOf(row);
              const Icon = LinkKind.icon(kind);
              return (
                <li
                  key={key}
                  className="flex min-h-12 items-center gap-2.5 py-1.5"
                >
                  <Tooltip content={LinkKind.tip(kind)}>
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/12 text-primary">
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                  </Tooltip>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {LinkKind.label(kind)}
                    </span>
                    <LinkFacts row={row} now={now} />
                  </span>
                  <CopyButton row={row} />
                  <DropdownMenu>
                    <DropdownTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Options for ${LinkKind.label(kind)} link`}
                          data-focus-key={key}
                        />
                      }
                    >
                      <EllipsisVerticalIcon aria-hidden="true" />
                    </DropdownTrigger>
                    <DropdownContent align="end" className="w-44">
                      <MenuItem
                        index={0}
                        icon={PencilIcon}
                        label="Edit"
                        closeOnClick
                        onSelect={() => {
                          setConfirming(null);
                          setEditing({ kind: "share", link: row.link, key });
                        }}
                      />
                      <MenuItem
                        index={1}
                        icon={PowerIcon}
                        label="Turn off"
                        destructive
                        closeOnClick
                        onSelect={() => {
                          setEditing(null);
                          setConfirming(key);
                        }}
                      />
                    </DropdownContent>
                  </DropdownMenu>
                </li>
              );
            })}
          </ul>
        )}
        {(error || shares.error) && (
          <p role="alert" className="pt-2 text-pretty text-sm text-destructive">
            {error ?? shares.error?.message}
          </p>
        )}
      </div>
    </ShareSection>
  );
}
