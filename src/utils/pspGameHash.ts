import { md5 } from './md5';

const SECTOR = 2048;
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const ascii = new TextDecoder();
type Disc = Blob | Uint8Array;
type Extent = { offset: number; size: number; directory: boolean };

function length(disc: Disc): number {
  return disc instanceof Uint8Array ? disc.byteLength : disc.size;
}

async function read(
  disc: Disc,
  offset: number,
  size: number,
): Promise<Uint8Array> {
  if (offset < 0 || size < 0 || offset + size > length(disc)) {
    throw new Error('Truncated PSP disc image.');
  }
  if (disc instanceof Uint8Array) return disc.subarray(offset, offset + size);
  return new Uint8Array(await disc.slice(offset, offset + size).arrayBuffer());
}

function extent(bytes: Uint8Array, start: number): Extent {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    offset: v.getUint32(start + 2, true) * SECTOR,
    size: v.getUint32(start + 10, true),
    directory: (bytes[start + 25] & 2) !== 0,
  };
}

async function find(
  disc: Disc,
  parent: Extent,
  names: string[],
): Promise<Extent[]> {
  if (!parent.directory || parent.size > 4 * 1024 * 1024) {
    throw new Error('Invalid PSP disc directory.');
  }
  const dir = await read(disc, parent.offset, parent.size);
  const found = new Map<string, Extent>();
  for (let i = 0; i < dir.length; ) {
    const size = dir[i];
    if (size === 0) {
      i = (Math.floor(i / SECTOR) + 1) * SECTOR;
      continue;
    }
    if (size < 34 || i + size > dir.length || 33 + dir[i + 32] > size) {
      throw new Error('Invalid PSP disc directory record.');
    }
    const name = ascii
      .decode(dir.subarray(i + 33, i + 33 + dir[i + 32]))
      .split(';')[0]
      .toUpperCase();
    if (names.includes(name) && !found.has(name)) {
      if ((dir[i + 25] & 128) !== 0) {
        throw new Error('Unsupported PSP disc file layout.');
      }
      found.set(name, extent(dir, i));
    }
    i += size;
  }
  return names.map((name) => {
    const item = found.get(name);
    if (!item || !item.size) throw new Error(`PSP disc is missing ${name}.`);
    return item;
  });
}

/** Match rcheevos: MD5(PARAM.SFO || EBOOT.BIN), or the PBP file hash. */
export async function hashPspGame(disc: Disc): Promise<string> {
  const magic = await read(disc, 0, 4);
  const kind = ascii.decode(magic);
  if (kind === '\0PBP') {
    return md5(await read(disc, 0, Math.min(length(disc), MAX_HASH_BYTES)));
  }
  if (kind === 'CISO' || kind === 'ZISO') {
    throw new Error(
      'RetroAchievements matching currently needs an uncompressed PSP ISO or PBP.',
    );
  }
  let root: Extent | undefined;
  for (
    let index = 16;
    index < 48 && (index + 1) * SECTOR <= length(disc);
    index++
  ) {
    const v = await read(disc, index * SECTOR, SECTOR);
    if (ascii.decode(v.subarray(1, 6)) !== 'CD001' || v[0] === 255) break;
    if (v[0] !== 1) continue;
    if (v[156] < 34 || (v[128] | (v[129] << 8)) !== SECTOR) {
      throw new Error('Unsupported PSP disc layout.');
    }
    root = extent(v, 156);
    break;
  }
  if (!root)
    throw new Error('No PSP ISO or PBP found for RetroAchievements matching.');
  const [game] = await find(disc, root, ['PSP_GAME']);
  const [sfo, sysdir] = await find(disc, game, ['PARAM.SFO', 'SYSDIR']);
  const [boot] = await find(disc, sysdir, ['EBOOT.BIN']);
  if (sfo.directory || boot.directory)
    throw new Error('Invalid PSP disc metadata or executable.');
  const [meta, program] = await Promise.all([
    read(disc, sfo.offset, Math.min(sfo.size, MAX_HASH_BYTES)),
    read(disc, boot.offset, Math.min(boot.size, MAX_HASH_BYTES)),
  ]);
  const input = new Uint8Array(meta.length + program.length);
  input.set(meta);
  input.set(program, meta.length);
  return md5(input);
}
