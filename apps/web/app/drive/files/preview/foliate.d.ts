// external: foliate-js 1.0.1 ships JavaScript without types; these declare the parts used.

declare module "foliate-js/vendor/zip.js" {
  export type ZipEntry = {
    filename: string;
    directory: boolean;
    uncompressedSize: number;
    getData(
      writer: { writable: WritableStream<Uint8Array<ArrayBuffer>> },
      options: { signal?: AbortSignal },
    ): Promise<unknown>;
  };
  export function configure(options: { useWebWorkers: boolean }): void;
  export class BlobReader {
    constructor(blob: Blob);
    size: number;
    initialized: boolean;
    init(): void | Promise<void>;
    readUint8Array(index: number, length: number): Promise<Uint8Array>;
  }
  export class ZipReader {
    constructor(reader: BlobReader);
    getEntriesGenerator(): AsyncGenerator<ZipEntry, boolean>;
    close(): Promise<void>;
  }
}

declare module "foliate-js/epub.js" {
  export type TocItem = {
    label?: string;
    href?: string;
    subitems?: TocItem[] | null;
  };
  /** Each resource as the loader is about to make it an address; `data` may be replaced. */
  export type ResourceData = {
    data: unknown;
    type: string;
    readonly name: string;
  };
  /** A manifest item; the loader reads its media type each time it loads the item. */
  export type ManifestItem = { id: string; href: string; mediaType: string };
  export type Resources = {
    manifest: ManifestItem[];
    spine: { idref: string }[];
    getItemByID(id: string): ManifestItem | undefined;
  };
  export type Book = {
    toc?: TocItem[];
    resources: Resources;
    transformTarget: EventTarget;
    getCover(): Promise<Blob | null>;
    destroy(): void;
  };
  export class EPUB {
    constructor(loader: {
      loadText: (name: string) => Promise<string> | null;
      loadBlob: (name: string, type?: string) => Promise<Blob> | null;
      getSize: (name: string) => number;
    });
    init(): Promise<Book>;
  }
}

declare module "foliate-js/mobi.js" {
  import type { TocItem } from "foliate-js/epub.js";
  /**
   * A MOBI 6 or KF8 book. Each section and text resource is offered to `transformTarget` as a
   * `data` event (see patches/foliate-js@1.0.1.patch); `name` is `section:…` or the resource's
   * `kindle:` address, and `type` may be missing for a flow that names none.
   */
  export type KindleBook = {
    toc?: TocItem[];
    /** Each page of the book; one with no `load` is not part of the reading order. */
    sections: readonly { load?: () => Promise<string> }[];
    transformTarget: EventTarget;
    getCover(): Promise<Blob | undefined>;
    destroy(): void;
  };
  /** Decoding passed one of `limits`, the patch's budget for one book. */
  export class DecodeLimitError extends RangeError {}
  /** A MOBI 6 book's text passed `limits.textBytes`, which `limit` says. */
  export class TextTooLargeError extends DecodeLimitError {
    readonly limit: number;
  }
  /** A rendition of the book says its text is encrypted: nothing in it was decoded. */
  export class ProtectedBookError extends Error {}
  export class MOBI {
    constructor(options: {
      /** Inflates a font; it may stop once its output passes `limit` bytes. */
      unzlib: (data: Uint8Array, limit: number) => Promise<Uint8Array>;
      /** Stops reading and decoding the book, as closing it does. */
      signal: AbortSignal;
      limits: {
        recordBytes: number;
        resourceBytes: number;
        totalBytes: number;
        textBytes: number;
      };
    });
    open(file: Blob): Promise<KindleBook>;
  }
}

declare module "foliate-js/view.js" {
  import type { Book, TocItem } from "foliate-js/epub.js";
  import type { KindleBook } from "foliate-js/mobi.js";
  export type Relocation = {
    fraction?: number;
    cfi?: string;
    tocItem?: TocItem | null;
  };
  export type Renderer = HTMLElement & {
    setStyles?: (styles: string) => void;
  };
  export class View extends HTMLElement {
    renderer?: Renderer;
    open(book: Book | KindleBook): Promise<void>;
    init(options: {
      lastLocation?: string | null;
      showTextStart?: boolean;
    }): Promise<void>;
    close(): void;
    goLeft(): Promise<void> | void;
    goRight(): Promise<void> | void;
    prev(): Promise<void>;
    next(): Promise<void>;
    goTo(target: string | number): Promise<void>;
    goToFraction(fraction: number): Promise<void>;
  }
}
