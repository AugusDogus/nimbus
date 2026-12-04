/**
 * A minimal compound file writer for tests: version 3 (512-byte sectors), the named streams at
 * the root, those under 4096 bytes in the mini stream as the format requires.
 */
const sectorSize = 512;
const free = 0xffffffff;
const end = 0xfffffffe;
const fatMark = 0xfffffffd;

export function compoundFile(streams: Record<string, Uint8Array>) {
  const named = Object.entries(streams);
  const small = named.filter(([, bytes]) => bytes.length < 4096);
  const large = named.filter(([, bytes]) => bytes.length >= 4096);
  const sectorsOf = (size: number, unit = sectorSize) => Math.ceil(size / unit);

  // The mini stream: each small stream in whole 64-byte mini sectors, chained in the mini FAT.
  const miniFat: number[] = [];
  const miniStarts: number[] = [];
  for (const [, bytes] of small) {
    const count = Math.max(1, sectorsOf(bytes.length, 64));
    miniStarts.push(miniFat.length);
    for (let index = 0; index < count; index++)
      miniFat.push(index === count - 1 ? end : miniFat.length + 1);
  }
  const miniData = new Uint8Array(miniFat.length * 64);
  small.forEach(([, bytes], index) =>
    miniData.set(bytes, (miniStarts[index] ?? 0) * 64),
  );

  const entries = 1 + named.length;
  const layout = [
    sectorsOf(entries * 128),
    sectorsOf(miniFat.length * 4),
    sectorsOf(miniData.length),
    ...large.map(([, bytes]) => sectorsOf(bytes.length)),
  ];
  const content = layout.reduce((sum, count) => sum + count, 0);
  let fatSectors = 1;
  while (fatSectors * 128 < content + fatSectors) fatSectors++;
  const fat: number[] = Array.from({ length: fatSectors }, () => fatMark);
  const starts = layout.map((count) => {
    if (count === 0) return end;
    const start = fat.length;
    for (let index = 0; index < count; index++)
      fat.push(index === count - 1 ? end : fat.length + 1);
    return start;
  });
  while (fat.length % 128) fat.push(free);

  const out = new Uint8Array(sectorSize * (1 + fat.length));
  const view = new DataView(out.buffer);
  const at = (sector: number) => (sector + 1) * sectorSize;
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  view.setUint16(0x18, 0x3e, true);
  view.setUint16(0x1a, 3, true);
  view.setUint16(0x1c, 0xfffe, true);
  view.setUint16(0x1e, 9, true);
  view.setUint16(0x20, 6, true);
  view.setUint32(0x2c, fatSectors, true);
  view.setUint32(0x30, starts[0] ?? end, true);
  view.setUint32(0x38, 4096, true);
  view.setUint32(0x3c, starts[1] ?? end, true);
  view.setUint32(0x40, layout[1] ?? 0, true);
  view.setUint32(0x44, end, true);
  for (let index = 0; index < 109; index++)
    view.setUint32(0x4c + index * 4, index < fatSectors ? index : free, true);
  fat.forEach((value, index) => view.setUint32(at(0) + index * 4, value, true));

  // Directory: the root, then each stream as the right sibling of the one before.
  const entry = (
    index: number,
    name: string,
    type: number,
    start: number,
    size: number,
  ) => {
    const base = at(starts[0] ?? 0) + index * 128;
    for (let char = 0; char < name.length; char++)
      view.setUint16(base + char * 2, name.charCodeAt(char), true);
    view.setUint16(base + 0x40, (name.length + 1) * 2, true);
    view.setUint8(base + 0x42, type);
    view.setUint32(base + 0x44, free, true);
    view.setUint32(
      base + 0x48,
      type === 2 && index < entries - 1 ? index + 1 : free,
      true,
    );
    view.setUint32(base + 0x4c, type === 5 && entries > 1 ? 1 : free, true);
    view.setUint32(base + 0x74, start, true);
    view.setUint32(base + 0x78, size, true);
  };
  entry(0, "Root Entry", 5, starts[2] ?? end, miniData.length);
  const ordered = [...small, ...large];
  ordered.forEach(([name, bytes], index) =>
    entry(
      index + 1,
      name,
      2,
      index < small.length
        ? (miniStarts[index] ?? end)
        : (starts[3 + index - small.length] ?? end),
      bytes.length,
    ),
  );
  miniFat.forEach((value, index) =>
    view.setUint32(at(starts[1] ?? 0) + index * 4, value, true),
  );
  if (miniData.length) out.set(miniData, at(starts[2] ?? 0));
  large.forEach(([, bytes], index) =>
    out.set(bytes, at(starts[3 + index] ?? 0)),
  );
  return out;
}
