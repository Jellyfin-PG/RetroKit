import { md5 } from './md5';

const SECTOR = 2048;
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const ascii = new TextDecoder();
const encoder = new TextEncoder();

type Disc = Blob | Uint8Array;
type DiscEntry = { offset: number; length: number; directory: boolean };

function sizeOf(disc: Disc): number {
  return disc instanceof Uint8Array ? disc.byteLength : disc.size;
}

async function read(disc: Disc, offset: number, length: number) {
  if (
    offset < 0 ||
    length < 0 ||
    offset > sizeOf(disc) ||
    length > sizeOf(disc) - offset
  ) {
    throw new Error('Truncated PlayStation 2 disc image.');
  }
  if (disc instanceof Uint8Array) return disc.subarray(offset, offset + length);
  return new Uint8Array(
    await disc.slice(offset, offset + length).arrayBuffer(),
  );
}

function entry(disc: Disc, record: Uint8Array): DiscEntry {
  if (
    record.length < 34 ||
    33 + record[32] > record.length ||
    record[32] === 0
  ) {
    throw new Error('Invalid PlayStation 2 ISO directory record.');
  }
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  const sector = view.getUint32(2, true);
  const length = view.getUint32(10, true);
  const offset = sector * SECTOR;
  if (
    sector !== view.getUint32(6) ||
    length !== view.getUint32(14) ||
    record[1] !== 0 ||
    record[26] !== 0 ||
    record[27] !== 0 ||
    (record[25] & 128) !== 0 ||
    offset > sizeOf(disc) ||
    length > sizeOf(disc) - offset
  ) {
    throw new Error('Unsupported or truncated PlayStation 2 ISO extent.');
  }
  return { offset, length, directory: (record[25] & 2) !== 0 };
}

async function find(
  disc: Disc,
  dir: DiscEntry,
  name: string,
): Promise<DiscEntry> {
  if (!dir.directory || !dir.length || dir.length > MAX_DIRECTORY_BYTES) {
    throw new Error('Invalid PlayStation 2 ISO directory.');
  }
  const expected = name.toUpperCase();
  const bytes = await read(disc, dir.offset, dir.length);
  for (let i = 0; i < bytes.length; ) {
    const length = bytes[i];
    if (!length) {
      i += SECTOR - (i % SECTOR);
      continue;
    }
    if (
      length < 34 ||
      length > bytes.length - i ||
      length > SECTOR - (i % SECTOR) ||
      bytes[i + 32] === 0 ||
      33 + bytes[i + 32] > length
    ) {
      throw new Error('Invalid PlayStation 2 ISO directory record.');
    }
    const filename = ascii.decode(
      bytes.subarray(i + 33, i + 33 + bytes[i + 32]),
    );
    if (filename.split(';', 1)[0].toUpperCase() === expected) {
      return entry(disc, bytes.subarray(i, i + length));
    }
    i += length;
  }
  throw new Error(`File not found in PlayStation 2 ISO: ${name}`);
}

/** Verify media identity using the rcheevos PS2 ISO recipe, not a partial-disc checksum. */
export async function hashPs2Game(disc: Disc): Promise<string> {
  let root: DiscEntry | undefined;
  for (
    let sector = 16;
    sector < 48 && (sector + 1) * SECTOR <= sizeOf(disc);
    sector++
  ) {
    const pvd = await read(disc, sector * SECTOR, SECTOR);
    if (ascii.decode(pvd.subarray(1, 6)) !== 'CD001' || pvd[0] === 255) break;
    if (pvd[0] !== 1) continue;
    const view = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
    if (
      pvd[6] !== 1 ||
      view.getUint16(128, true) !== SECTOR ||
      view.getUint16(130) !== SECTOR
    ) {
      throw new Error('Unsupported PlayStation 2 ISO layout.');
    }
    root = entry(disc, pvd.subarray(156, 156 + pvd[156]));
    break;
  }
  if (!root)
    throw new Error(
      'RetroAchievements matching needs a 2048-byte-sector PlayStation 2 ISO.',
    );

  const system = await find(disc, root, 'SYSTEM.CNF');
  if (!system.length || system.directory)
    throw new Error('Invalid PlayStation 2 SYSTEM.CNF.');
  const contents = ascii
    .decode(await read(disc, system.offset, SECTOR - 1))
    .split('\0', 1)[0];
  const line = /^BOOT2[ \t]*=[ \t]*([^\s;]+)/m.exec(contents);
  const executable = line?.[1]
    .replace(/^cdrom0:/, '')
    .replace(/^\\+/, '')
    .slice(0, 63);
  if (!executable || !/^[\x21-\x7e]+$/.test(executable)) {
    throw new Error('No PlayStation 2 BOOT2 executable found.');
  }

  let file = root;
  for (const segment of executable.split('\\')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('Invalid PlayStation 2 executable path.');
    }
    file = await find(disc, file, segment);
  }
  if (
    file.directory ||
    file.length < 4 ||
    sizeOf(disc) - file.offset < SECTOR
  ) {
    throw new Error('Invalid PlayStation 2 boot executable.');
  }

  // Keep the exact BOOT2 spelling, as required by the rcheevos PS2 recipe.
  const name = encoder.encode(executable);
  const payload = await read(
    disc,
    file.offset,
    Math.min(file.length, MAX_HASH_BYTES),
  );
  const input = new Uint8Array(name.length + payload.length);
  input.set(name);
  input.set(payload, name.length);
  return md5(input);
}
