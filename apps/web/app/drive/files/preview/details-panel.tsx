import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  Copy,
  FolderInput,
  History,
  Link2,
  Pencil,
  Share2,
  Trash2,
  Type,
  Upload,
  UserPlus,
  Users,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { FileKind } from "@/lib/file-kind";
import { toast } from "@/lib/toast";
import { trpcClient } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { DriveRoot } from "@nimbus/api/drive-root";
import { FolderLink } from "../folder-link";
import type { FileEntry } from "../types";
import { DetailsQueries } from "./details-queries";
import { LinkReach } from "@/lib/link-reach";
import {
  FileFacts,
  type ActivityEntry,
  type FileInfo,
  type MediaDetails,
  type Sharing,
} from "./file-facts";
import { useRemembered, type PreviewPreference } from "./preview-memory";
import type { TextContent } from "./text-content";

type Row = { label: string; value: ReactNode };

function Rows({ rows }: { rows: readonly Row[] }) {
  if (!rows.length) return null;
  return (
    <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="truncate text-muted-foreground">{row.label}</dt>
          <dd className="min-w-0 break-words tabular-nums">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({
  id,
  title,
  summary,
  action,
  children,
}: {
  id: "details" | "sharing" | "activity";
  title: string;
  /** One line shown in the header while the section is collapsed. */
  summary: string | null;
  action?: ReactNode;
  children: ReactNode;
}) {
  const preference: PreviewPreference = `section.${id}`;
  const [open, setOpen] = useRemembered(preference, true);
  const body = useId();
  return (
    <section
      aria-label={title}
      className="grid min-w-0 gap-1.5 border-border [&+&]:border-t [&+&]:pt-2"
    >
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={body}
          onClick={() => setOpen(!open)}
          className="-ml-1.5 flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-sm font-semibold outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] pointer-coarse:h-11"
        >
          <ChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              !open && "-rotate-90",
            )}
          />
          <span>{title}</span>
          {!open && summary && (
            <span className="ml-auto min-w-0 truncate pl-2 text-xs font-normal text-muted-foreground">
              {summary}
            </span>
          )}
        </button>
        {action}
      </div>
      <div id={body} hidden={!open} className="grid min-w-0 gap-2.5 pb-1">
        {children}
      </div>
    </section>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>;
}

/** Text that underlines like a link but acts in place. */
const inlineButton =
  "cursor-pointer underline decoration-current/35 underline-offset-[3px] outline-none hover:decoration-current focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] rounded-sm";

const copy = async (text: string, done: string) => {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error(
      "Nimbus could not copy to the clipboard. Select the text and copy it instead.",
    );
  }
};

/**
 * Where a photo was taken: hidden until asked for, and asked for again each time the panel
 * shows it. The answer is never cached by the browser's query cache or remembered.
 */
function PlaceRow({ path }: { path: string }) {
  const [shown, setShown] = useState(false);
  const place = useQuery({
    queryKey: ["details", "place", path],
    queryFn: () => trpcClient.details.place.query({ path }),
    enabled: shown,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const toggle = (
    <button
      type="button"
      className={cn(inlineButton, shown && "text-muted-foreground")}
      onClick={() => setShown(!shown)}
      aria-label={
        shown
          ? "Hide where this photo was taken"
          : "Show where this photo was taken"
      }
    >
      {shown ? "Hide" : "Show"}
    </button>
  );
  if (!shown)
    return (
      <span className="flex items-center gap-1.5">
        <Muted>Hidden</Muted>
        {toggle}
      </span>
    );
  const value = place.data;
  return (
    <span className="flex flex-wrap items-center gap-x-1.5">
      {place.isPending ? (
        <Skeleton
          role="status"
          aria-label="Loading where this photo was taken"
          className="h-3.5 w-36 motion-reduce:animate-none"
        />
      ) : place.isError ? (
        <Muted>Could not load</Muted>
      ) : value ? (
        <span>
          {Math.abs(value.latitude).toFixed(4)}°{" "}
          {value.latitude < 0 ? "S" : "N"},{" "}
          {Math.abs(value.longitude).toFixed(4)}°{" "}
          {value.longitude < 0 ? "W" : "E"}
        </span>
      ) : (
        <Muted>Not recorded</Muted>
      )}
      {toggle}
    </span>
  );
}

function HashRow({ path, enabled }: { path: string; enabled: boolean }) {
  const hash = useQuery({
    queryKey: ["details", "hash", path],
    queryFn: ({ signal }) =>
      trpcClient.details.hash.query({ path }, { signal }),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  if (hash.isPending)
    return (
      <span
        role="status"
        className="flex h-5 items-center text-muted-foreground"
      >
        <Spinner size={14} />
        <span className="sr-only">Computing SHA-256</span>
      </span>
    );
  if (hash.isError) return <Muted>Could not compute</Muted>;
  const result = hash.data;
  if (result.kind === "too-large")
    return <Muted>Too large to compute here</Muted>;
  if (result.kind === "changed") return <Muted>Changed while reading</Muted>;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span
        className="truncate font-mono text-xs"
        title={result.sha256}
      >{`${result.sha256.slice(0, 10)}…${result.sha256.slice(-4)}`}</span>
      <Tooltip content="Copy SHA-256">
        <Button
          variant="ghost"
          size="icon-compact"
          aria-label="Copy SHA-256"
          className="-my-1 shrink-0"
          onClick={() => void copy(result.sha256, "SHA-256 copied")}
        >
          <Copy />
        </Button>
      </Tooltip>
    </span>
  );
}

/** Rows that depend on what kind of file it is. */
function kindRows(
  entry: FileEntry,
  media: MediaDetails | undefined,
  text: TextContent | undefined,
  hashEnabled: boolean,
): Row[] {
  const kind = FileKind.of(entry.name);
  const rows: (Row | null)[] = [];
  const row = (label: string, value: ReactNode | null | undefined) =>
    value === null || value === undefined || value === ""
      ? null
      : { label, value };
  if (media?.kind === "video")
    rows.push(
      row(
        "Length",
        media.duration === null ? null : FileFacts.duration(media.duration),
      ),
      row(
        "Resolution",
        media.width && media.height ? `${media.width} × ${media.height}` : null,
      ),
      row(
        "Frame rate",
        media.frameRate === null
          ? null
          : `${Math.round(media.frameRate * 100) / 100} fps`,
      ),
      row(
        "Codec",
        [media.videoCodec, media.audioCodec]
          .flatMap((name) => (name ? [FileFacts.codec(name)] : []))
          .join(" · "),
      ),
      row(
        "Bitrate",
        media.bitrate === null ? null : FileFacts.bitrate(media.bitrate),
      ),
      row(
        "Rotation",
        media.rotation === null
          ? null
          : `${Math.abs(media.rotation)}°, shown upright`,
      ),
    );
  else if (media?.kind === "audio")
    rows.push(
      row(
        "Length",
        media.duration === null ? null : FileFacts.duration(media.duration),
      ),
      row(
        "Quality",
        [
          media.bitrate === null ? null : FileFacts.bitrate(media.bitrate),
          media.codec ? FileFacts.codec(media.codec) : null,
        ]
          .filter(Boolean)
          .join(" "),
      ),
      row("Channels", FileFacts.channels(media.channels, media.sampleRate)),
    );
  else if (media?.kind === "image")
    rows.push(
      row("Taken", media.taken ? FileFacts.taken(media.taken) : null),
      row("Camera", media.camera),
      row(
        "Lens",
        [
          media.lens,
          media.exposure.focalLength === null
            ? null
            : `${Math.round(media.exposure.focalLength)} mm`,
        ]
          .filter(Boolean)
          .join(" at "),
      ),
      row("Exposure", FileFacts.exposure(media.exposure)),
      media.hasPlace
        ? { label: "Place", value: <PlaceRow path={entry.path} /> }
        : null,
    );
  else if (media?.kind === "pdf")
    rows.push(
      row("Pages", String(media.pages)),
      row("Page size", FileFacts.pageSize(media.pageSize)),
      row("Title", media.title),
    );
  else if (kind.type === "book")
    rows.push(
      row("Title", media?.kind === "book" ? media.title : null),
      row("Author", media?.kind === "book" ? media.author : null),
      {
        label: "SHA-256",
        value: <HashRow path={entry.path} enabled={hashEnabled} />,
      },
    );
  else if (
    (FileKind.isText(kind) || kind.type === "unknown") &&
    text?.type === "text"
  )
    rows.push(
      row("Encoding", FileFacts.encoding(text.encoding)),
      row("Line endings", FileFacts.lineEndings(text.text)),
    );
  else if (
    kind.type === "other" ||
    kind.type === "unknown" ||
    kind.type === "office" ||
    kind.type === "archive" ||
    kind.type === "binary" ||
    kind.type === "database" ||
    kind.type === "unplayable"
  )
    rows.push({
      label: "SHA-256",
      value: <HashRow path={entry.path} enabled={hashEnabled} />,
    });
  return rows.filter((entry) => entry !== null);
}

function folderOf(path: string) {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** The folder trail as the breadcrumb spells it: "Files › Projects › Autumn". */
function trail(folder: string) {
  return [DriveRoot.label, ...(folder ? folder.split("/") : [])].join(" › ");
}

function DetailsSection({
  entry,
  info,
  media,
  text,
  hashEnabled,
  onVersions,
  onLeave,
}: {
  entry: FileEntry;
  info: FileInfo | undefined;
  media: MediaDetails | undefined;
  text: TextContent | undefined;
  hashEnabled: boolean;
  onVersions: () => void;
  onLeave: () => void;
}) {
  const modified = info?.modified ?? entry.mtime;
  const folder = folderOf(entry.path);
  const rows: Row[] = [
    ...(modified === null
      ? []
      : [{ label: "Modified", value: FileFacts.day(modified) }]),
    ...(info?.created
      ? [{ label: "Created", value: FileFacts.day(info.created) }]
      : []),
    {
      label: "In",
      value: (
        <FolderLink
          path={folder}
          onClick={onLeave}
          className="underline decoration-current/35 underline-offset-[3px] hover:decoration-current"
        >
          {trail(folder)}
        </FolderLink>
      ),
    },
    ...(info?.versions
      ? [
          {
            label: "Versions",
            value: (
              <button
                type="button"
                className={inlineButton}
                onClick={onVersions}
              >
                {info.versions} earlier
              </button>
            ),
          },
        ]
      : []),
  ];
  return (
    <Section
      id="details"
      title="Details"
      summary={modified === null ? null : `Modified ${FileFacts.day(modified)}`}
    >
      <Rows rows={kindRows(entry, media, text, hashEnabled)} />
      <Rows rows={rows} />
    </Section>
  );
}

/** A soft color per name, so people are told apart at a glance. */
const hueOf = (name: string) =>
  [...name].reduce(
    (hash, character) => (hash * 31 + character.charCodeAt(0)) % 360,
    7,
  );

function Avatar({ name, icon }: { name: string; icon?: ReactNode }) {
  return (
    <span
      aria-hidden
      style={icon ? undefined : { "--hue": hueOf(name) }}
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold",
        icon
          ? "bg-muted text-muted-foreground [&_svg]:size-3.5"
          : "bg-[hsl(var(--hue)_50%_88%)] text-[hsl(var(--hue)_45%_28%)] dark:bg-[hsl(var(--hue)_22%_30%)] dark:text-[hsl(var(--hue)_60%_86%)]",
      )}
    >
      {icon ?? name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

function ListRow({
  avatar,
  title,
  detail,
  end,
  faded,
}: {
  avatar: ReactNode;
  title: string;
  detail?: string;
  end: ReactNode;
  faded?: boolean;
}) {
  return (
    <li
      className={cn(
        "flex min-h-10 min-w-0 items-center gap-2.5 pointer-coarse:min-h-12",
        faded && "opacity-55",
      )}
    >
      {avatar}
      <span className="grid min-w-0 flex-1 text-sm leading-[18px]">
        <span className="truncate">{title}</span>
        {detail && (
          <small className="truncate text-xs leading-4 text-muted-foreground">
            {detail}
          </small>
        )}
      </span>
      {end}
    </li>
  );
}

function sharingSummary(sharing: Sharing | undefined, now: number) {
  if (!sharing) return null;
  if (sharing.kind === "viewer")
    return `You: ${FileFacts.access[sharing.permission].toLowerCase()}`;
  const names = sharing.people
    .filter((person) => !(person.kind === "user" && person.you))
    .map((person) => person.name);
  const live = sharing.links.filter(
    (link) =>
      link.kind === "partial" ||
      link.expiresAt === null ||
      link.expiresAt > now,
  ).length;
  const parts = [
    names.length > 2 ? `${names[0]} +${names.length - 1}` : names.join(", "),
    live ? `${live} ${live === 1 ? "link" : "links"}` : "",
  ].filter(Boolean);
  return parts.join(" · ") || "Not shared";
}

function SharingSection({
  sharing,
  failed,
  onManage,
}: {
  sharing: Sharing | undefined;
  failed: boolean;
  onManage: () => void;
}) {
  const manages = sharing?.kind === "manager";
  // When the section opened: links expiring while it shows keep their look until it reopens.
  const [now] = useState(() => Date.now());
  return (
    <Section
      id="sharing"
      title="Sharing"
      summary={sharingSummary(sharing, now)}
      action={
        manages && (
          <Tooltip content="Manage sharing">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Manage sharing"
              className="pointer-coarse:size-11"
              onClick={onManage}
            >
              <UserPlus />
            </Button>
          </Tooltip>
        )
      }
    >
      {failed ? (
        <p className="text-sm text-muted-foreground">
          Sharing could not be loaded.
        </p>
      ) : !sharing ? (
        <ul role="status" aria-label="Loading sharing" className="grid gap-0.5">
          {["w-28", "w-20"].map((width) => (
            <li
              key={width}
              aria-hidden
              className="flex min-h-10 items-center gap-2.5 pointer-coarse:min-h-12"
            >
              <Skeleton className="size-7 shrink-0 rounded-full motion-reduce:animate-none" />
              <Skeleton
                className={cn("h-3.5", width, "motion-reduce:animate-none")}
              />
            </li>
          ))}
        </ul>
      ) : sharing.kind === "viewer" ? (
        <ul className="grid gap-0.5">
          <ListRow
            avatar={<Avatar name="You" />}
            title="You"
            end={
              <span className="shrink-0 text-xs text-muted-foreground">
                {FileFacts.access[sharing.permission]}
              </span>
            }
          />
        </ul>
      ) : sharing.people.length === 0 && sharing.links.length === 0 ? (
        <p className="text-sm text-muted-foreground">Not shared</p>
      ) : (
        <ul className="grid gap-0.5">
          {sharing.people.map((person) => (
            <ListRow
              key={`${person.kind}:${person.id}`}
              avatar={
                person.kind === "group" ? (
                  <Avatar name={person.name} icon={<Users />} />
                ) : (
                  <Avatar name={person.name} />
                )
              }
              title={
                person.kind === "user" && person.you
                  ? `${person.name} (you)`
                  : person.name
              }
              detail={
                [
                  person.kind === "group" && person.members !== null
                    ? `${person.members} ${person.members === 1 ? "person" : "people"}`
                    : null,
                  person.via === null ? null : `Via ${person.via}`,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
              end={
                <span className="shrink-0 text-xs text-muted-foreground">
                  {FileFacts.access[person.permission]}
                </span>
              }
            />
          ))}
          {sharing.links.map((link) => {
            if (link.kind === "partial")
              return (
                <ListRow
                  key={link.id}
                  avatar={<Avatar name="link" icon={<Link2 />} />}
                  title={`Link${LinkReach.fromItem(link.others)}`}
                  detail="You do not manage all its items"
                  end={null}
                />
              );
            const expired = link.expiresAt !== null && link.expiresAt <= now;
            const name = `${FileFacts.linkMode(link.mode)} link${LinkReach.fromItem(link.others)}`;
            return (
              <ListRow
                key={link.id}
                faded={expired}
                avatar={<Avatar name="link" icon={<Link2 />} />}
                title={name.charAt(0).toUpperCase() + name.slice(1)}
                detail={FileFacts.linkFacts(link, now).join(" · ")}
                end={
                  !expired && (
                    <Tooltip content="Copy link">
                      <Button
                        variant="ghost"
                        size="icon-compact"
                        aria-label={`Copy ${name}`}
                        className="shrink-0 pointer-coarse:size-9"
                        onClick={() =>
                          void copy(
                            `${window.location.origin}/s/${link.token}`,
                            "Link copied",
                          )
                        }
                      >
                        <Copy />
                      </Button>
                    </Tooltip>
                  )
                }
              />
            );
          })}
        </ul>
      )}
    </Section>
  );
}

const eventIcon = (event: ActivityEntry["event"]) => {
  switch (event.kind) {
    case "uploaded":
    case "replaced":
      return Upload;
    case "edited":
      return Pencil;
    case "renamed":
      return Type;
    case "moved":
    case "copied":
      return FolderInput;
    case "trashed":
      return Trash2;
    case "restored":
    case "version_restored":
      return History;
    case "access_added":
    case "access_removed":
      return UserPlus;
    case "link_created":
    case "link_updated":
    case "link_removed":
    case "link_item_removed":
      return Link2;
    case "sharing_changed":
      return Share2;
  }
};

/** Events shown before All activity. */
const FIRST_EVENTS = 4;

function ActivitySection({
  path,
  enabled,
}: {
  path: string;
  enabled: boolean;
}) {
  const [all, setAll] = useState(false);
  const pages = useInfiniteQuery({
    ...DetailsQueries.activity(path),
    enabled,
  });
  const events = pages.data?.pages.flatMap((page) => page.events) ?? [];
  const shown = all ? events : events.slice(0, FIRST_EVENTS);
  const latest = events[0];
  return (
    <Section
      id="activity"
      title="Activity"
      summary={
        latest
          ? `${FileFacts.when(latest.at)} · ${FileFacts.activityText(latest.event)}`
          : pages.isSuccess
            ? "None"
            : null
      }
    >
      {pages.isError ? (
        <p className="text-sm text-muted-foreground">
          Activity could not be loaded.
        </p>
      ) : pages.isPending ? (
        <ul
          role="status"
          aria-label="Loading activity"
          className="grid gap-0.5"
        >
          {["w-40", "w-32", "w-36"].map((width) => (
            <li
              key={width}
              aria-hidden
              className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2.5 py-1 text-sm leading-[18px]"
            >
              <Skeleton className="size-4 motion-reduce:animate-none" />
              <Skeleton
                className={cn(
                  "h-3.5",
                  width,
                  "max-w-full motion-reduce:animate-none",
                )}
              />
              <Skeleton className="h-3 w-8 motion-reduce:animate-none" />
            </li>
          ))}
        </ul>
      ) : events.length === 0 ? (
        <p className="text-sm text-muted-foreground">No activity recorded</p>
      ) : (
        <>
          <ul className="grid gap-0.5">
            {shown.map((entry) => {
              const Icon = eventIcon(entry.event);
              return (
                <li
                  key={entry.id}
                  className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-2.5 py-1 text-sm leading-[18px]"
                >
                  <Icon
                    aria-hidden
                    className="mt-px size-4 text-muted-foreground"
                  />
                  <span className="min-w-0 break-words">
                    <b className="font-semibold">
                      {FileFacts.actorName(entry.actor)}
                    </b>{" "}
                    {FileFacts.activityText(entry.event)}
                  </span>
                  <time
                    dateTime={new Date(entry.at).toISOString()}
                    title={new Date(entry.at).toLocaleString()}
                    className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                  >
                    {FileFacts.when(entry.at)}
                  </time>
                </li>
              );
            })}
          </ul>
          {!all && (events.length > FIRST_EVENTS || pages.hasNextPage) ? (
            <button
              type="button"
              className={cn(
                inlineButton,
                "justify-self-start text-sm text-muted-foreground",
              )}
              onClick={() => setAll(true)}
            >
              All activity
            </button>
          ) : (
            all &&
            pages.hasNextPage && (
              <button
                type="button"
                disabled={pages.isFetchingNextPage}
                aria-busy={pages.isFetchingNextPage || undefined}
                className={cn(
                  inlineButton,
                  "inline-flex items-center gap-1.5 justify-self-start text-sm text-muted-foreground",
                )}
                onClick={() => void pages.fetchNextPage()}
              >
                Earlier activity
                {pages.isFetchingNextPage && <Spinner size={12} />}
              </button>
            )
          )}
        </>
      )}
    </Section>
  );
}

export type DetailsPanelProps = {
  entry: FileEntry;
  info: FileInfo | undefined;
  media: MediaDetails | undefined;
  /** The text a text preview loaded, for its encoding and line endings. */
  text: TextContent | undefined;
  /** Whether the panel can be seen: nothing loads until it can. */
  visible: boolean;
  onShare: () => void;
  onVersions: () => void;
  /** The preview closes as a link in it leaves for a folder. */
  onLeave: () => void;
};

/** Details, Sharing and Activity, each collapsible, its open or closed state remembered. */
export function DetailsSections({
  entry,
  info,
  media,
  text,
  visible,
  onShare,
  onVersions,
  onLeave,
}: DetailsPanelProps) {
  const sharing = useQuery({
    ...DetailsQueries.sharing(entry.path),
    enabled: visible,
  });
  return (
    <div className="grid min-w-0 content-start gap-3.5">
      <DetailsSection
        entry={entry}
        info={info}
        media={media}
        text={text}
        hashEnabled={visible}
        onVersions={onVersions}
        onLeave={onLeave}
      />
      <SharingSection
        sharing={sharing.data}
        failed={sharing.isError}
        onManage={onShare}
      />
      <ActivitySection path={entry.path} enabled={visible} />
    </div>
  );
}
