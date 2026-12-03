/**
 * Streams at the top of a Microsoft compound file ([MS-CFB]), the container of Word 97-2003
 * documents and PowerPoint 97-2003 presentations. The file is hostile: every offset is checked
 * against the bytes, and every sector chain visits a sector at most once, so a loop or a chain
 * past the end reads as damaged rather than running on.
 */
export type CompoundFile =
  | { type: "ready"; streams: Map<string, Uint8Array> }
  | { type: "damaged" };

const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** Sector numbers at and above this mark ends and unused sectors, never a sector. */
const maxSector = 0xfffffffa;
const endOfChain = 0xfffffffe;
const noStream = 0xffffffff;

class Damaged extends Error {}

function check(condition: boolean): asserts condition {
  if (!condition) throw new Damaged();
}

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Little-endian 32-bit words, as every table in the file is stored. */
function words(bytes: Uint8Array) {
  const view = viewOf(bytes);
  return Uint32Array.from({ length: bytes.length >> 2 }, (_, index) =>
    view.getUint32(index * 4, true),
  );
}

/** Whether `bytes` start as a compound file does. */
const is = (bytes: Uint8Array) =>
  signature.every((byte, index) => bytes[index] === byte);

/** The streams named `names` at the top of the compound file `bytes`; others are not read. */
function read(bytes: Uint8Array, names: readonly string[]): CompoundFile {
  try {
    return { type: "ready", streams: streams(bytes, new Set(names)) };
  } catch (error) {
    if (error instanceof Damaged || error instanceof RangeError)
      return { type: "damaged" };
    throw error;
  }
}

function streams(bytes: Uint8Array, names: ReadonlySet<string>) {
  check(is(bytes) && bytes.length >= 512);
  const header = viewOf(bytes);
  const u32 = (offset: number) => header.getUint32(offset, true);
  const shift = header.getUint16(0x1e, true);
  check(shift === 9 || shift === 12);
  check(header.getUint16(0x20, true) === 6);
  const sectorSize = 1 << shift;
  const miniCutoff = u32(0x38);
  // A file cut short may end in a partial sector, which reads as far as it goes.
  const sectors = Math.ceil(bytes.length / sectorSize) - 1;
  const sector = (index: number) => {
    check(index < sectors);
    const start = (index + 1) * sectorSize;
    return bytes.subarray(start, start + sectorSize);
  };

  // The FAT's own sectors: 109 named in the header, the rest in a chain of DIFAT sectors.
  const fatSectors = [...words(bytes.subarray(0x4c, 0x200))];
  const seenDifat = new Set<number>();
  for (let difat = u32(0x44); difat < maxSector;) {
    check(!seenDifat.has(difat) && seenDifat.size < sectors);
    seenDifat.add(difat);
    const listed = words(sector(difat));
    fatSectors.push(...listed.subarray(0, listed.length - 1));
    difat = listed[listed.length - 1] ?? endOfChain;
  }
  const used = fatSectors.filter((each) => each < maxSector);
  check(used.length <= sectors);
  const fat = words(join(used.map(sector), used.length * sectorSize));

  /** The sectors of a chain from `start` in `table`, each at most once. */
  const chain = (table: Uint32Array, start: number) => {
    const found: number[] = [];
    const seen = new Set<number>();
    for (let at = start; at !== endOfChain;) {
      const next = table[at];
      check(next !== undefined && !seen.has(at));
      seen.add(at);
      found.push(at);
      at = next;
    }
    return found;
  };

  const directorySectors = chain(fat, u32(0x30));
  const directory = join(
    directorySectors.map(sector),
    directorySectors.length * sectorSize,
  );
  const entries = Math.floor(directory.length / 128);
  const entry = (index: number) => {
    check(index < entries);
    const at = index * 128;
    const view = viewOf(directory.subarray(at, at + 128));
    const nameBytes = Math.min(view.getUint16(0x40, true), 64);
    // Version 3 files leave the size's high half undefined; version 4 files need it zero here.
    check(shift === 9 || view.getUint32(0x7c, true) === 0);
    return {
      name: new TextDecoder("utf-16le").decode(
        directory.subarray(at, at + Math.max(0, nameBytes - 2)),
      ),
      type: view.getUint8(0x42),
      left: view.getUint32(0x44, true),
      right: view.getUint32(0x48, true),
      child: view.getUint32(0x4c, true),
      start: view.getUint32(0x74, true),
      size: view.getUint32(0x78, true),
    };
  };
  const root = entry(0);
  check(root.type === 5);

  const regular = (start: number, size: number) =>
    join(chain(fat, start).map(sector), size);

  // The mini stream holds streams smaller than the cutoff, in 64-byte sectors of its own.
  let mini: { table: Uint32Array; data: Uint8Array } | null = null;
  const small = (start: number, size: number) => {
    if (mini === null) {
      const tableSectors = chain(fat, u32(0x3c));
      const container = chain(fat, root.start);
      mini = {
        table: words(
          join(tableSectors.map(sector), tableSectors.length * sectorSize),
        ),
        data: join(
          container.map(sector),
          Math.min(root.size, container.length * sectorSize),
        ),
      };
    }
    const { table, data } = mini;
    return join(
      chain(table, start).map((at) => data.subarray(at * 64, at * 64 + 64)),
      size,
    );
  };

  // The root's children form a tree by name; every entry is visited once.
  const found = new Map<string, Uint8Array>();
  const visited = new Set<number>();
  const pending = [root.child];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === noStream) continue;
    check(!visited.has(next));
    visited.add(next);
    const each = entry(next);
    pending.push(each.left, each.right);
    if (each.type !== 2 || !names.has(each.name)) continue;
    check(each.size <= bytes.length);
    found.set(
      each.name,
      each.size < miniCutoff
        ? small(each.start, each.size)
        : regular(each.start, each.size),
    );
  }
  return found;
}

/** `parts` joined and cut to `size`, which they must reach. */
function join(parts: Uint8Array[], size: number) {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    if (offset >= size) break;
    const take = part.subarray(0, size - offset);
    out.set(take, offset);
    offset += take.length;
  }
  check(offset === size);
  return out;
}

export const CompoundFile = { read, is } as const;
