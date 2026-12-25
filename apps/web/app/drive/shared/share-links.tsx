import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  Link2Icon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  UnlinkIcon,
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
import { refreshPublicLinks } from "./refresh-public-links";

/** A public link to the item, whoever made it (see `shares.forItem`). */
type ItemShareLink = inferRouterOutputs<WebRouter>["shares"]["forItem"][number];

/** A row in Links: a public link, or an upload link into a folder. */
type LinkRow =
  | { kind: "share"; link: ItemShareLink }
  | { kind: "upload"; link: UploadLink };

/** A row whose address its viewer may copy: not a link to items they do not all manage. */
type CopyableRow =
  | { kind: "share"; link: Extract<ItemShareLink, { kind: "managed" }> }
  | { kind: "upload"; link: UploadLink };

/** What a row's question asks before it changes the link. */
type Confirming = { key: string; action: "turnOff" | "removeItem" };

const keyOf = (row: LinkRow) => `${row.kind}:${row.link.id}`;
const kindOf = (row: CopyableRow) =>
  row.kind === "share" ? row.link.mode : "upload";
const urlOf = (row: CopyableRow) =>
  `${window.location.origin}/${row.kind === "share" ? "s" : "r"}/${row.link.token}`;
const copyable = (row: LinkRow): CopyableRow | null =>
  row.kind === "upload"
    ? row
    : row.link.kind === "managed"
      ? { kind: "share", link: row.link }
      : null;
/** When a row's link was made, as far as its viewer may know: those they cannot see last. */
const createdOf = (row: LinkRow) => {
  if (row.kind === "upload") return row.link.createdAt;
  return row.link.kind === "partial"
    ? Number.NEGATIVE_INFINITY
    : row.link.createdAt;
};
/** How many items a public link opens besides this one. */
const othersOf = (link: ItemShareLink) =>
  link.kind === "managed" ? link.targets.length - 1 : link.others;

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
function LinkFacts({ row, now }: { row: CopyableRow; now: number }) {
  const { expiresAt, passwordProtected } = row.link;
  const limits = row.kind === "upload" ? uploadLimits(row.link) : null;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
      {row.kind === "share" && othersOf(row.link) > 0 && (
        <span>Link{LinkReach.fromItem(othersOf(row.link))}</span>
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

/**
 * A link to this item and others that its viewer does not all manage: how many it opens, and
 * what they may do, never its address or settings.
 */
function PartialLinkRow({
  link,
  focusKey,
  onChange,
}: {
  link: Extract<ItemShareLink, { kind: "partial" }>;
  focusKey: string;
  onChange: (action: Confirming["action"]) => void;
}) {
  return (
    <li className="flex min-h-12 items-center gap-2.5 py-1.5">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Link2Icon className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">
          Link{LinkReach.fromItem(link.others)}
        </span>
        <span className="block text-pretty text-xs text-muted-foreground">
          You do not manage all its items
        </span>
      </span>
      <DropdownMenu>
        <DropdownTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Options for link${LinkReach.fromItem(link.others)}`}
              data-focus-key={focusKey}
            />
          }
        >
          <EllipsisVerticalIcon aria-hidden="true" />
        </DropdownTrigger>
        <DropdownContent align="end" className="w-60">
          <MenuItem
            index={0}
            icon={UnlinkIcon}
            label="Remove items you manage"
            destructive
            closeOnClick
            onSelect={() => onChange("removeItem")}
          />
          {link.creator.kind === "you" && (
            <MenuItem
              index={1}
              icon={PowerIcon}
              label="Turn off"
              destructive
              closeOnClick
              onSelect={() => onChange("turnOff")}
            />
          )}
        </DropdownContent>
      </DropdownMenu>
    </li>
  );
}

/** Copies `row`'s address; `label` names its kind, as a dialog may list several links. */
function CopyButton({ row, label }: { row: CopyableRow; label: string }) {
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

/** Asks before a link stops working, or stops opening this item, in the row's place. */
function ChangeConfirm({
  row,
  action,
  busy,
  onCancel,
  onConfirm,
}: {
  row: LinkRow;
  action: Confirming["action"];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const items = row.kind === "share" ? othersOf(row.link) + 1 : 1;
  return (
    <li className="my-0.5 flex flex-wrap items-center gap-2 rounded-lg bg-destructive/10 px-2.5 py-2">
      <p className="min-w-44 flex-1 text-pretty text-sm">
        {action === "removeItem" ? (
          <>
            <span className="font-medium">
              Remove the items you manage from this link?
            </span>{" "}
            The link stops opening them. Its other items stay shared.
          </>
        ) : (
          <>
            <span className="font-medium">Turn off this link?</span>{" "}
            {row.kind === "upload"
              ? "Files already received stay."
              : items > 1
                ? `Its address stops working for good, for all ${items} items.`
                : "Its address stops working for good."}
          </>
        )}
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
        {action === "removeItem" ? "Remove" : "Turn off"}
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
  ].sort((a, b) => createdOf(b) - createdOf(a));
  const now = Math.max(shares.dataUpdatedAt, requests.dataUpdatedAt);
  const [editing, setEditing] = useState<
    (LinkEditing & { key: string }) | null
  >(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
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
  const change = async (row: LinkRow, action: Confirming["action"]) => {
    setBusy(true);
    setError(null);
    try {
      if (row.kind === "upload")
        await trpcClient.fileRequests.revoke.mutate({ id: row.link.id });
      else if (action === "removeItem")
        await trpcClient.shares.removeItems.mutate({ id: row.link.id });
      else await trpcClient.shares.revoke.mutate({ id: row.link.id });
      if (row.kind === "share") await refreshPublicLinks();
      else await queryClient.invalidateQueries({ queryKey: ["file-requests"] });
      close("new");
      toast.success(
        row.kind === "upload"
          ? "Upload link turned off"
          : action === "removeItem"
            ? "Removed from the link"
            : "Link turned off",
      );
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The link could not be changed. It is unchanged. Try again.",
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
              if (confirming?.key === key)
                return (
                  <ChangeConfirm
                    key={key}
                    row={row}
                    action={confirming.action}
                    busy={busy}
                    onCancel={() => close(key)}
                    onConfirm={() => void change(row, confirming.action)}
                  />
                );
              // Who manages only some of a link's items sees how many it opens, may take theirs
              // out of it, and may turn it off when they made it.
              if (row.kind === "share" && row.link.kind === "partial")
                return (
                  <PartialLinkRow
                    key={key}
                    link={row.link}
                    focusKey={key}
                    onChange={(action) => {
                      setEditing(null);
                      setConfirming({ key, action });
                    }}
                  />
                );
              const copy = copyable(row);
              if (!copy) return null;
              const kind = kindOf(copy);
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
                    <LinkFacts row={copy} now={now} />
                  </span>
                  <CopyButton row={copy} label={LinkKind.label(kind)} />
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
                            copy.kind === "share"
                              ? { kind: "share", link: copy.link, key }
                              : { kind: "upload", link: copy.link, key },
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
                          setConfirming({ key, action: "turnOff" });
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
