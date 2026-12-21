import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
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
import { ByteSize } from "@/lib/byte-size";
import { LinkReach } from "@/lib/link-reach";
import { queryClient, trpcClient } from "@/lib/trpc";
import { toast } from "@/lib/toast";
import type { WebRouter } from "@/server/web-router";
import {
  LinkEditor,
  type CreatedLink,
  type LinkEditing,
  type UploadLink,
} from "./link-editor";
import { LinkKind } from "./link-kind";
import { ShareSection } from "./share-section";

/** A public link to the item, whoever made it (see `shares.forItem`). */
type ItemShareLink = inferRouterOutputs<WebRouter>["shares"]["forItem"][number];

/** A row in Links: a public link, or an upload link into a folder. */
type LinkRow =
  | { kind: "share"; link: ItemShareLink }
  | { kind: "upload"; link: UploadLink };

const keyOf = (row: LinkRow) => `${row.kind}:${row.link.id}`;
const kindOf = (row: LinkRow) =>
  row.kind === "share" ? row.link.mode : "upload";
const urlOf = (row: LinkRow) =>
  `${window.location.origin}/${row.kind === "share" ? "s" : "r"}/${row.link.token}`;

const hour = 60 * 60 * 1000;
const day = 24 * hour;

/** Time left before `expiresAt`, as of `now`: "6d left", "5h left" or "Expired". */
function timeLeft(expiresAt: number, now: number) {
  const left = expiresAt - now;
  if (left <= 0) return "Expired";
  if (left < day) return `${Math.max(1, Math.round(left / hour))}h left`;
  return `${Math.round(left / day)}d left`;
}

function uploadLimits(link: UploadLink) {
  const limits = [
    link.maxFiles !== null && `${link.maxFiles} files`,
    link.maxFileBytes !== null && `${ByteSize.format(link.maxFileBytes)} each`,
    link.maxTotalBytes !== null &&
      `${ByteSize.format(link.maxTotalBytes)} total`,
  ].filter((limit) => limit !== false);
  return limits.length ? `Max ${limits.join(", ")}` : null;
}

const opens = (count: number) => `${count} ${count === 1 ? "open" : "opens"}`;

/**
 * The facts under a link's type: who made it when someone else did, expiry, password, and its
 * opens or upload limits.
 */
function LinkFacts({ row, now }: { row: LinkRow; now: number }) {
  const { expiresAt, passwordProtected } = row.link;
  const limits = row.kind === "upload" ? uploadLimits(row.link) : null;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
      {row.kind === "share" && row.link.targets.length > 1 && (
        <span>Link{LinkReach.fromItem(row.link.targets.length - 1)}</span>
      )}
      {row.kind === "share" && row.link.creator.kind === "person" && (
        <span className="max-w-full truncate">By {row.link.creator.name}</span>
      )}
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
      {row.kind === "share" ? (
        <span>
          {row.link.maxDownloads === null
            ? opens(row.link.downloadCount)
            : `${row.link.downloadCount}/${opens(row.link.maxDownloads)}`}
        </span>
      ) : (
        limits && <span>{limits}</span>
      )}
    </span>
  );
}

/** Copies `row`'s address; `label` names its kind, as a dialog may list several links. */
function CopyButton({ row, label }: { row: LinkRow; label: string }) {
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
        aria-label={copied ? "Copied" : `Copy ${label} link`}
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
  row,
  busy,
  onCancel,
  onConfirm,
}: {
  row: LinkRow;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <li className="my-0.5 flex flex-wrap items-center gap-2 rounded-lg bg-destructive/10 px-2.5 py-2">
      <p className="min-w-44 flex-1 text-pretty text-sm">
        <span className="font-medium">Turn off this link?</span>{" "}
        {row.kind === "upload"
          ? "Files already received stay."
          : row.link.targets.length > 1
            ? `Its address stops working for good, for all ${row.link.targets.length} items.`
            : "Its address stops working for good."}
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
 * The links to `entry`: every public link to it, whoever made it, and this account's upload links
 * for a folder. Each row copies, edits in place or turns off; New link opens the same editor above
 * them. Reports through `onUnsavedChange` whether an open editor holds changes.
 */
export function ShareLinks({
  entry,
  name,
  exposure,
  onUnsavedChange,
}: {
  entry: { path: string; type: string };
  /** The item as warnings name it. */
  name: string;
  exposure: HomesExposure | undefined;
  onUnsavedChange: (unsaved: boolean) => void;
}) {
  const folder = entry.type === "dir";
  const shares = useQuery({
    // Under "shares", so whatever changes a link refreshes this list too.
    queryKey: ["shares", "item", entry.path],
    queryFn: () => trpcClient.shares.forItem.query({ path: entry.path }),
  });
  const requests = useQuery({
    queryKey: ["file-requests"],
    queryFn: () => trpcClient.fileRequests.list.query(),
    enabled: folder,
  });
  const rows: LinkRow[] = [
    ...(shares.data ?? []).map((link) => ({ kind: "share" as const, link })),
    ...(folder ? (requests.data ?? []) : [])
      .filter((link) => link.path === entry.path)
      .map((link) => ({ kind: "upload" as const, link })),
  ].sort((a, b) => b.link.createdAt - a.link.createdAt);
  const now = Math.max(shares.dataUpdatedAt, requests.dataUpdatedAt);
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
      if (row.kind === "share")
        await trpcClient.shares.revoke.mutate({ id: row.link.id });
      else await trpcClient.fileRequests.revoke.mutate({ id: row.link.id });
      await queryClient.invalidateQueries({
        queryKey: [row.kind === "share" ? "shares" : "file-requests"],
      });
      close("new");
      toast.success(
        row.kind === "upload" ? "Upload link turned off" : "Link turned off",
      );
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
    const noun = link.kind === "upload" ? "Upload link" : "Link";
    navigator.clipboard.writeText(link.url).then(
      () => toast.success(`${noun} created and copied`),
      () => toast.success(`${noun} created. Copy it from its row.`),
    );
  };
  const editor = (editing: LinkEditing & { key: string }) => (
    <LinkEditor
      editing={editing}
      path={entry.path}
      name={name}
      folder={folder}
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
                    row={row}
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
                  <CopyButton row={row} label={LinkKind.label(kind)} />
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
                          setEditing(
                            row.kind === "share"
                              ? { kind: "share", link: row.link, key }
                              : { kind: "upload", link: row.link, key },
                          );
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
        {(error || shares.error || requests.error) && (
          <p role="alert" className="pt-2 text-pretty text-sm text-destructive">
            {error ?? shares.error?.message ?? requests.error?.message}
          </p>
        )}
      </div>
    </ShareSection>
  );
}
