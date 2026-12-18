// SPDX-License-Identifier: GPL-2.0-or-later
import { isCardFile } from './memory-card.js';

const ROOT = '/user/GC';
const isSafeCard = (path) => isCardFile(path) && !/[\\\x00-\x1f]/.test(path);

export function exportCards(FS) {
  const cards = {};
  if (!FS.analyzePath(ROOT).exists) return cards;
  function collect(path) {
    for (const name of FS.readdir(path)) {
      if (name === '.' || name === '..') continue;
      const full = path + '/' + name;
      const mode = FS.lstat(full).mode;
      if (FS.isDir(mode)) collect(full);
      else if (FS.isFile(mode) && isSafeCard(full)) cards[full] = FS.readFile(full).slice();
    }
  }
  collect(ROOT);
  return cards;
}

export function importCards(FS, cards) {
  if (!cards || typeof cards !== 'object' || Array.isArray(cards)) throw new Error('Expected a named memory-card map.');
  const entries = Object.entries(cards);
  if (!entries.length || entries.some(([path, bytes]) =>
      !isSafeCard(path) || !(bytes instanceof Uint8Array) || !bytes.byteLength)) {
    throw new Error('Each GameCube card needs a valid /user/GC path and bytes.');
  }
  // Validate the whole map before touching the filesystem. Do not remove unrelated saves.
  for (const [path, bytes] of entries) {
    FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    FS.writeFile(path, bytes);
  }
}
