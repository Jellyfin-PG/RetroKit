// SPDX-License-Identifier: GPL-2.0-or-later
export const MAX_RAM_READ = 4096;
const BUTTONS = new Set(['A', 'B', 'X', 'Y', 'Z', 'Start', 'L', 'R', 'DU', 'DD', 'DL', 'DR']);
const AXES = [['ML', 'MR'], ['MU', 'MD'], ['CL', 'CR'], ['CU', 'CD']];
export const validSlot = (slot) => Number.isInteger(slot) && slot >= 1 && slot <= 3;

export function createGameCubeBridge({ names, commit, memory, saveSlot, loadSlot }) {
  const index = new Map(names.map((name, i) => [name, i]));
  const input = new Float32Array(names.length);
  const set = (name, value) => { input[index.get(name)] = value; };
  return Object.freeze({
    input,
    setButton(name, pressed) {
      if (!BUTTONS.has(name) || typeof pressed !== 'boolean') return false;
      set(name, Number(pressed));
      if (name === 'L' || name === 'R') set(name + 'A', Number(pressed));
      commit();
      return true;
    },
    setAxis(axis, value) {
      if (!Number.isInteger(axis) || !AXES[axis] || !Number.isFinite(value)) return false;
      const [negative, positive] = AXES[axis];
      set(negative, Math.min(1, Math.max(0, -value)));
      set(positive, Math.min(1, Math.max(0, value)));
      commit();
      return true;
    },
    clearInput() {
      input.fill(0);
      commit();
    },
    async getMemorySize() {
      return (await memory(0, 0))?.size ?? 0;
    },
    async readMemory(offset, length) {
      if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffff ||
          !Number.isInteger(length) || length < 1 || length > MAX_RAM_READ) return null;
      return (await memory(offset, length))?.bytes ?? null;
    },
    async saveState(slot) { return validSlot(slot) && await saveSlot(slot); },
    async loadState(slot) { return validSlot(slot) && await loadSlot(slot); },
  });
}

export function decodeRamReply(text, expectedLength) {
  const result = /^(\d+):(\d+):([0-9a-f]*)$/.exec(text);
  if (!result || Number(result[2]) === 0 || result[3].length !== expectedLength * 2) return null;
  const bytes = new Uint8Array(expectedLength);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(result[3].slice(i * 2, i * 2 + 2), 16);
  return { size: Number(result[2]), bytes };
}
