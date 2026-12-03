// Nimbus's own icons, without an icon theme: kept apart from the theme's code (file-icon-theme.tsx)
// so pages without an account, such as a public link's, draw them at first paint for little code.
import {
  BookOpenText,
  File,
  FileArchive,
  FileBox,
  FileBraces,
  FileChartPie,
  FileCode,
  FileCog,
  FileDatabase,
  FileDiff,
  FileDigit,
  FileImage,
  FileKey,
  FileLock,
  FileMusic,
  FilePenLine,
  FilePlay,
  FileScan,
  FileSpreadsheet,
  FileSymlink,
  FileTerminal,
  FileText,
  FileType,
  FileVideoCamera,
  Folder,
  type LucideIcon,
} from "lucide-react";
import { FileCategory } from "@/lib/file-category";

const glyphs: Record<FileCategory, LucideIcon> = {
  pdf: FileText,
  doc: FileText,
  text: FileText,
  markdown: FilePenLine,
  sheet: FileSpreadsheet,
  slides: FileChartPie,
  archive: FileArchive,
  code: FileCode,
  web: FileCode,
  config: FileBraces,
  settings: FileCog,
  shell: FileTerminal,
  patch: FileDiff,
  audio: FileMusic,
  video: FileVideoCamera,
  subtitles: FileText,
  image: FileImage,
  design: FileImage,
  vector: FileImage,
  model: FileBox,
  disk: FileBox,
  package: FileBox,
  font: FileType,
  key: FileKey,
  locked: FileLock,
  database: FileDatabase,
  book: BookOpenText,
  map: FileScan,
  binary: FileDigit,
  game: FilePlay,
  link: FileSymlink,
};

/** Nimbus's own icon for an entry, a folder or a file of `name`'s type, in `className`'s box. */
export function NimbusIcon({
  type,
  name,
  className,
}: {
  type: string;
  name: string;
  className: string;
}) {
  return type === "dir" ? (
    <Folder
      aria-hidden
      className={`${className} fill-muted text-muted-foreground`}
    />
  ) : (
    <FileIcon name={name} className={className} />
  );
}

/** Nimbus's own icon for a file: a tinted page by type, or a page lettered with the extension. */
function FileIcon({ name, className }: { name: string; className: string }) {
  const glyph = FileCategory.glyph(name);
  if (glyph.kind === "label") {
    const tint = glyph.category ? `var(--file-${glyph.category})` : undefined;
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className={className}
        style={tint ? { color: tint } : undefined}
      >
        <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
        <path d="M14 2v5a1 1 0 0 0 1 1h5" />
        <text
          x="12"
          y="17.6"
          textAnchor="middle"
          fontSize={glyph.text.length > 3 ? 5.2 : 6.2}
          fontWeight={700}
          fill="currentColor"
          stroke="none"
          letterSpacing="-0.2"
          style={{ fontFamily: "inherit" }}
        >
          {glyph.text}
        </text>
      </svg>
    );
  }
  const Icon = glyph.kind === "category" ? glyphs[glyph.category] : File;
  return (
    <Icon
      aria-hidden
      className={className}
      style={
        glyph.kind === "category"
          ? { color: `var(--file-${glyph.category})` }
          : undefined
      }
    />
  );
}
